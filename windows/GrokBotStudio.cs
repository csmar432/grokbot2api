// GrokBotStudio.cs — Native Windows Desktop Launcher + System Tray App (zero external SDK, builds with built-in .NET 4 csc.exe)
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Windows.Forms;

namespace GrokBotStudio
{
    internal sealed class TrayApp : ApplicationContext
    {
        private readonly NotifyIcon _tray;
        private readonly string _rootDir;
        private readonly string _dataDir;
        private readonly int _port;
        private readonly object _logLock = new object();
        private Process _serverProc;

        public TrayApp()
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            string parentDir = Directory.GetParent(exeDir)?.FullName ?? exeDir;
            _rootDir = File.Exists(Path.Combine(exeDir, "src", "server.mjs"))
                ? exeDir
                : (File.Exists(Path.Combine(parentDir, "src", "server.mjs")) ? parentDir : exeDir);
            string envData = Environment.GetEnvironmentVariable("GROKBOT_DATA_DIR");
            _dataDir = !string.IsNullOrWhiteSpace(envData)
                ? envData
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "GrokBot Studio");
            Directory.CreateDirectory(_dataDir);

            int p;
            _port = int.TryParse(Environment.GetEnvironmentVariable("GROKBOT_PORT"), out p) && p > 0 ? p : 3010;

            Icon icon = SystemIcons.Application;
            string icoPath = Path.Combine(_rootDir, "GrokBotStudio.ico");
            if (File.Exists(icoPath))
            {
                try { icon = new Icon(icoPath); } catch { }
            }

            var menu = new ContextMenuStrip();
            menu.Items.Add("打开主窗口", null, (s, e) => OpenAppWindow());
            menu.Items.Add("在浏览器打开", null, (s, e) => OpenDefaultBrowser());
            menu.Items.Add("重启本地网关", null, (s, e) => RestartServer());
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出 GrokBot Studio", null, (s, e) => ExitApp());

            _tray = new NotifyIcon
            {
                Icon = icon,
                Text = "GrokBot Studio — 多账号号池 & 循环探测",
                Visible = true,
                ContextMenuStrip = menu
            };
            _tray.DoubleClick += (s, e) => OpenAppWindow();

            ThreadPool.QueueUserWorkItem(_ => EnsureServerAndOpen());
        }

        private string FindNodeExe()
        {
            string[] candidates = {
                Path.Combine(_rootDir, "runtime", "node.exe"),
                Path.Combine(_rootDir, "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"),
                "node.exe"
            };
            foreach (string c in candidates)
            {
                if (c == "node.exe" || File.Exists(c)) return c;
            }
            return "node.exe";
        }

        private static bool IsPortOpen(int port)
        {
            try
            {
                using (var client = new TcpClient())
                {
                    var res = client.BeginConnect("127.0.0.1", port, null, null);
                    bool ok = res.AsyncWaitHandle.WaitOne(TimeSpan.FromMilliseconds(250));
                    if (ok) client.EndConnect(res);
                    return ok;
                }
            }
            catch { return false; }
        }

        private bool IsServerReady()
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + _port + "/healthz");
                req.Proxy = null; // bypass Clash/system proxy for localhost
                req.Timeout = 1000;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch { return false; }
        }

        private void StartServer()
        {
            string script = Path.Combine(_rootDir, "src", "server.mjs");
            if (!File.Exists(script))
            {
                MessageBox.Show("未找到服务端脚本：" + script, "GrokBot Studio", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            string node = FindNodeExe();
            var psi = new ProcessStartInfo
            {
                FileName = node,
                Arguments = "\"" + script + "\" " + _port,
                WorkingDirectory = _rootDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            psi.EnvironmentVariables["GROKBOT_DATA_DIR"] = _dataDir;
            psi.EnvironmentVariables["NODE_USE_ENV_PROXY"] = "1";
            if (string.IsNullOrEmpty(psi.EnvironmentVariables["HTTPS_PROXY"]) && string.IsNullOrEmpty(psi.EnvironmentVariables["https_proxy"]))
            {
                int proxyPort = IsPortOpen(7897) ? 7897 : (IsPortOpen(7890) ? 7890 : 0);
                if (proxyPort > 0)
                {
                    string proxyUrl = "http://127.0.0.1:" + proxyPort;
                    psi.EnvironmentVariables["HTTP_PROXY"] = proxyUrl;
                    psi.EnvironmentVariables["HTTPS_PROXY"] = proxyUrl;
                }
            }

            try
            {
                var p = new Process { StartInfo = psi, EnableRaisingEvents = true };
                string logPath = Path.Combine(_dataDir, "grokbot2api.log");
                p.OutputDataReceived += (s, e) => { if (e.Data != null) lock (_logLock) { try { File.AppendAllText(logPath, e.Data + "\r\n"); } catch { } } };
                p.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (_logLock) { try { File.AppendAllText(logPath, e.Data + "\r\n"); } catch { } } };
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                _serverProc = p;
            }
            catch (Exception ex)
            {
                MessageBox.Show("启动 Node.js 失败（请确认已安装 Node.js 22+）：\n" + ex.Message, "GrokBot Studio", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void StopOwnedServer()
        {
            try
            {
                if (_serverProc != null && !_serverProc.HasExited)
                {
                    _serverProc.Kill();
                    _serverProc.WaitForExit(2000);
                }
            }
            catch { }
            _serverProc = null;
        }

        private void EnsureServerAndOpen()
        {
            if (!IsServerReady())
            {
                StartServer();
                for (int i = 0; i < 60; i++)
                {
                    if (IsServerReady()) break;
                    Thread.Sleep(250);
                }
            }
            OpenAppWindow();
        }

        private void RestartServer()
        {
            StopOwnedServer();
            ThreadPool.QueueUserWorkItem(_ => EnsureServerAndOpen());
        }

        private void OpenAppWindow()
        {
            string url = "http://127.0.0.1:" + _port + "/";
            string[] browsers = {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Google", "Chrome", "Application", "chrome.exe")
            };
            foreach (string b in browsers)
            {
                if (File.Exists(b))
                {
                    try
                    {
                        string profile = Path.Combine(_dataDir, "ui-profile");
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = b,
                            Arguments = "--app=\"" + url + "\" --window-size=1240,820 --user-data-dir=\"" + profile + "\"",
                            UseShellExecute = false
                        });
                        return;
                    }
                    catch { }
                }
            }
            OpenDefaultBrowser();
        }

        private void OpenDefaultBrowser()
        {
            try { Process.Start(new ProcessStartInfo("http://127.0.0.1:" + _port + "/") { UseShellExecute = true }); } catch { }
        }

        private void ExitApp()
        {
            _tray.Visible = false;
            _tray.Dispose();
            StopOwnedServer();
            ExitThread();
        }

        [STAThread]
        private static void Main()
        {
            bool created;
            using (var mutex = new Mutex(true, "GrokBotStudio_SingleInstance_Mutex", out created))
            {
                if (!created)
                {
                    try { Process.Start(new ProcessStartInfo("http://127.0.0.1:3010/") { UseShellExecute = true }); } catch { }
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayApp());
            }
        }
    }
}
