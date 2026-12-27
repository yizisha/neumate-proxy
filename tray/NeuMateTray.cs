using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace NeuMateProxyTray
{
    internal static class Program
    {
        private const string MutexName = "Local\\NeuMateLocalReverseProxy_SingleInstance_v1";

        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool createdNew;
            using (var mutex = new Mutex(true, MutexName, out createdNew))
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                int port = TrayAppContext.ReadPortFromConfig(baseDir);

                if (!createdNew)
                {
                    // Already running: just open WebUI and exit
                    TrayAppContext.OpenUrl("http://127.0.0.1:" + port);
                    return;
                }

                bool silent = false;
                foreach (var a in args)
                {
                    if (string.Equals(a, "--silent", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase))
                    {
                        silent = true;
                    }
                }

                Application.Run(new TrayAppContext(baseDir, silent));
            }
        }
    }

    internal sealed class TrayAppContext : ApplicationContext
    {
        private const string RunRegPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunRegName = "NeuMateProxyGateway";

        private readonly string _baseDir;
        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _autoStartItem;
        private readonly ToolStripMenuItem _statusItem;
        private readonly ToolStripMenuItem _copyOpenAIItem;
        private readonly ToolStripMenuItem _copyAnthItem;
        private readonly System.Windows.Forms.Timer _healthTimer;

        private Process _nodeProcess;
        private int _port;
        private bool _exiting;

        public TrayAppContext(string baseDir, bool silent)
        {
            _baseDir = baseDir;
            _port = ReadPortFromConfig(_baseDir);

            _statusItem = new ToolStripMenuItem("状态：正在启动...") { Enabled = false };
            var openUiItem = new ToolStripMenuItem("打开 WebUI 管理台", null, (s, e) => OpenWebUI())
            {
                Font = new Font(SystemFonts.MenuFont, FontStyle.Bold)
            };
            _copyOpenAIItem = new ToolStripMenuItem("", null, (s, e) => CopyToClipboard("http://127.0.0.1:" + _port + "/v1", "已复制 OpenAI Base URL"));
            _copyAnthItem = new ToolStripMenuItem("", null, (s, e) => CopyToClipboard("http://127.0.0.1:" + _port, "已复制 Anthropic Base URL"));
            var restartItem = new ToolStripMenuItem("重启网关服务", null, (s, e) => RestartNode(true));
            var launchNeumateItem = new ToolStripMenuItem("启动 NeuMate 客户端", null, (s, e) => LaunchNeuMate());
            _autoStartItem = new ToolStripMenuItem("开机自动启动", null, (s, e) => ToggleAutoStart())
            {
                CheckOnClick = false,
                Checked = IsAutoStartEnabled()
            };
            var openDirItem = new ToolStripMenuItem("打开网关目录", null, (s, e) => OpenFolder(_baseDir));
            var exitItem = new ToolStripMenuItem("退出网关", null, (s, e) => ExitGracefully());

            var menu = new ContextMenuStrip();
            menu.Items.Add(_statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(openUiItem);
            menu.Items.Add(_copyOpenAIItem);
            menu.Items.Add(_copyAnthItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(restartItem);
            menu.Items.Add(launchNeumateItem);
            menu.Items.Add(_autoStartItem);
            menu.Items.Add(openDirItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _trayIcon = new NotifyIcon
            {
                Icon = LoadOrCreateIcon(_baseDir),
                Text = "NeuMate 反向代理网关",
                ContextMenuStrip = menu,
                Visible = true
            };

            _trayIcon.MouseClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left)
                {
                    OpenWebUI();
                }
            };
            _trayIcon.BalloonTipClicked += (s, e) => OpenWebUI();

            SystemEvents.SessionEnding += (s, e) => StopNode();
            Application.ApplicationExit += (s, e) => Cleanup();

            UpdateMenuLabels();
            StartNode();

            _healthTimer = new System.Windows.Forms.Timer { Interval = 5000 };
            _healthTimer.Tick += (s, e) => RefreshStatus();
            _healthTimer.Start();

            // Wait briefly for server ready then open WebUI automatically on double-click
            ThreadPool.QueueUserWorkItem(_ =>
            {
                bool ready = WaitForPort(_port, 6000);
                if (!_exiting)
                {
                    if (ready)
                    {
                        if (!silent)
                        {
                            OpenWebUI();
                        }
                        ShowBalloon(
                            "NeuMate 反向代理已启动",
                            "WebUI: http://127.0.0.1:" + _port + "\nOpenAI: http://127.0.0.1:" + _port + "/v1\n点击托盘图标可随时打开管理台"
                        );
                    }
                    else
                    {
                        ShowBalloon(
                            "NeuMate 反向代理启动失败",
                            "未能监听端口 " + _port + "，请查看目录中的 proxy.log 排查原因。"
                        );
                    }
                }
            });
        }

        private void UpdateMenuLabels()
        {
            _copyOpenAIItem.Text = "复制 OpenAI 地址 (:" + _port + "/v1)";
            _copyAnthItem.Text = "复制 Anthropic 地址 (:" + _port + ")";
            bool alive = IsPortOpen(_port);
            _statusItem.Text = alive
                ? "状态：运行中 (127.0.0.1:" + _port + ")"
                : "状态：未响应 (:" + _port + ")";
            string tip = "NeuMate 反向代理 (" + (alive ? "运行中 :" + _port : "启动中") + ")";
            _trayIcon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        }

        private void RefreshStatus()
        {
            if (_exiting) return;
            try
            {
                if (_nodeProcess != null && _nodeProcess.HasExited && !IsPortOpen(_port))
                {
                    // Auto-recover if node exited unexpectedly
                    StartNode();
                }
                UpdateMenuLabels();
            }
            catch { }
        }

        private void StartNode()
        {
            StopNode();
            _port = ReadPortFromConfig(_baseDir);

            // If another process is already serving on this port, don't duplicate
            if (IsPortOpen(_port))
            {
                UpdateMenuLabels();
                return;
            }

            string serverJs = Path.Combine(_baseDir, "server.js");
            if (!File.Exists(serverJs))
            {
                MessageBox.Show("找不到 server.js：" + serverJs, "NeuMate Proxy", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            string nodePath = FindNodeExecutable();
            if (string.IsNullOrEmpty(nodePath))
            {
                MessageBox.Show("未找到 node.exe，请确认已安装 Node.js 并加入 PATH。", "NeuMate Proxy", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            string logPath = Path.Combine(_baseDir, "proxy.log");
            var psi = new ProcessStartInfo
            {
                FileName = nodePath,
                Arguments = "\"" + serverJs + "\"",
                WorkingDirectory = _baseDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };

            var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            proc.OutputDataReceived += (s, e) => AppendLog(logPath, e.Data);
            proc.ErrorDataReceived += (s, e) => AppendLog(logPath, e.Data != null ? "[ERR] " + e.Data : null);

            try
            {
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _nodeProcess = proc;
            }
            catch (Exception ex)
            {
                MessageBox.Show("启动 Node 网关失败：" + ex.Message, "NeuMate Proxy", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void StopNode()
        {
            try
            {
                if (_nodeProcess != null && !_nodeProcess.HasExited)
                {
                    _nodeProcess.Kill();
                    _nodeProcess.WaitForExit(2000);
                }
            }
            catch { }
            finally
            {
                try { if (_nodeProcess != null) _nodeProcess.Dispose(); } catch { }
                _nodeProcess = null;
            }
        }

        private void RestartNode(bool openUi)
        {
            StopNode();
            _port = ReadPortFromConfig(_baseDir);
            StartNode();
            ThreadPool.QueueUserWorkItem(_ =>
            {
                bool ok = WaitForPort(_port, 5000);
                if (ok)
                {
                    ShowBalloon("网关已重启", "当前监听地址：http://127.0.0.1:" + _port);
                    if (openUi) OpenWebUI();
                }
                else
                {
                    ShowBalloon("重启失败", "请查看 proxy.log 检查端口是否被占用。");
                }
            });
        }

        private void OpenWebUI()
        {
            _port = ReadPortFromConfig(_baseDir);
            OpenUrl("http://127.0.0.1:" + _port);
        }

        private void LaunchNeuMate()
        {
            string[] candidates =
            {
                @"D:\Dev\DuMate\DuMate.exe",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\DuMate\DuMate.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"DuMate\DuMate.exe")
            };

            // Also check dumate-install.json in APPDATA
            try
            {
                string installJson = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    @"qianfan-desktop-app\dumate-install.json"
                );
                if (File.Exists(installJson))
                {
                    string txt = File.ReadAllText(installJson, Encoding.UTF8);
                    var m = Regex.Match(txt, "\"(?:installPath|exePath|path)\"\\s*:\\s*\"([^\"]+)\"", RegexOptions.IgnoreCase);
                    if (m.Success)
                    {
                        string p = m.Groups[1].Value.Replace("\\\\", "\\");
                        if (Directory.Exists(p)) p = Path.Combine(p, "DuMate.exe");
                        if (File.Exists(p))
                        {
                            Process.Start(new ProcessStartInfo { FileName = p, UseShellExecute = true });
                            return;
                        }
                    }
                }
            }
            catch { }

            foreach (var c in candidates)
            {
                if (File.Exists(c))
                {
                    Process.Start(new ProcessStartInfo { FileName = c, UseShellExecute = true });
                    return;
                }
            }

            ShowBalloon("未找到 NeuMate 安装路径", "请手动打开 NeuMate 客户端。");
        }

        private bool IsAutoStartEnabled()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunRegPath, false))
                {
                    return key != null && key.GetValue(RunRegName) != null;
                }
            }
            catch { return false; }
        }

        private void ToggleAutoStart()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunRegPath, true))
                {
                    if (key == null) return;
                    if (IsAutoStartEnabled())
                    {
                        key.DeleteValue(RunRegName, false);
                        _autoStartItem.Checked = false;
                        ShowBalloon("开机自启已关闭", "已从 Windows 启动项移除。");
                    }
                    else
                    {
                        string exe = Application.ExecutablePath;
                        key.SetValue(RunRegName, "\"" + exe + "\" --silent");
                        _autoStartItem.Checked = true;
                        ShowBalloon("开机自启已开启", "下次开机将自动静默启动到右下角托盘。");
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("修改开机自启失败：" + ex.Message, "NeuMate Proxy", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void CopyToClipboard(string text, string title)
        {
            try
            {
                Clipboard.SetText(text);
                ShowBalloon(title, text);
            }
            catch { }
        }

        private void ShowBalloon(string title, string text)
        {
            try
            {
                _trayIcon.BalloonTipTitle = title;
                _trayIcon.BalloonTipText = text;
                _trayIcon.BalloonTipIcon = ToolTipIcon.Info;
                _trayIcon.ShowBalloonTip(2500);
            }
            catch { }
        }

        private void ExitGracefully()
        {
            _exiting = true;
            Cleanup();
            Application.Exit();
        }

        private void Cleanup()
        {
            _exiting = true;
            try { _healthTimer.Stop(); } catch { }
            StopNode();
            try
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
            }
            catch { }
        }

        private static readonly object LogLock = new object();
        private static void AppendLog(string logPath, string line)
        {
            if (line == null) return;
            try
            {
                lock (LogLock)
                {
                    File.AppendAllText(logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch { }
        }

        public static int ReadPortFromConfig(string baseDir)
        {
            try
            {
                string cfgPath = Path.Combine(baseDir, "config.json");
                if (File.Exists(cfgPath))
                {
                    string txt = File.ReadAllText(cfgPath, Encoding.UTF8);
                    var m = Regex.Match(txt, "\"port\"\\s*:\\s*(\\d+)");
                    if (m.Success)
                    {
                        int p;
                        if (int.TryParse(m.Groups[1].Value, out p) && p >= 1024 && p <= 65535)
                            return p;
                    }
                }
            }
            catch { }
            return 18765;
        }

        public static void OpenUrl(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
            }
            catch { }
        }

        private static void OpenFolder(string dir)
        {
            try
            {
                Process.Start(new ProcessStartInfo { FileName = "explorer.exe", Arguments = "\"" + dir + "\"", UseShellExecute = true });
            }
            catch { }
        }

        private static bool IsPortOpen(int port)
        {
            try
            {
                using (var client = new TcpClient())
                {
                    var res = client.BeginConnect("127.0.0.1", port, null, null);
                    bool ok = res.AsyncWaitHandle.WaitOne(250);
                    if (!ok) return false;
                    client.EndConnect(res);
                    return true;
                }
            }
            catch { return false; }
        }

        private static bool WaitForPort(int port, int timeoutMs)
        {
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (IsPortOpen(port)) return true;
                Thread.Sleep(200);
            }
            return false;
        }

        private static string FindNodeExecutable()
        {
            string[] common =
            {
                @"C:\Program Files\nodejs\node.exe",
                @"C:\Program Files (x86)\nodejs\node.exe"
            };

            // Check PATH first
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var dir in pathEnv.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    string candidate = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            foreach (var c in common)
            {
                if (File.Exists(c)) return c;
            }
            return null;
        }

        private static Icon LoadOrCreateIcon(string baseDir)
        {
            try
            {
                string icoPath = Path.Combine(baseDir, "tray", "app.ico");
                if (File.Exists(icoPath))
                {
                    return new Icon(icoPath);
                }
            }
            catch { }

            // Fallback procedural icon
            using (var bmp = new Bitmap(32, 32))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (var brush = new LinearGradientBrush(new Rectangle(0, 0, 32, 32), Color.FromArgb(91, 92, 230), Color.FromArgb(59, 130, 246), 45f))
                {
                    g.FillEllipse(brush, 1, 1, 30, 30);
                }
                using (var font = new Font("Segoe UI", 16f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                {
                    g.DrawString("N", font, Brushes.White, new RectangleF(0, 1, 32, 32), sf);
                }
                return Icon.FromHandle(bmp.GetHicon());
            }
        }
    }
}
