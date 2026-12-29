using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("Codex 续跑助手")]
[assembly: AssemblyProduct("Codex Quota Resumer")]
[assembly: AssemblyVersion("2.1.1.0")]
[assembly: AssemblyFileVersion("2.1.1.0")]

internal static class Launcher
{
    static void CreateDesktopShortcut(string desktop, string exe)
    {
        if (!Directory.Exists(desktop)) return;
        var path = Path.Combine(desktop, "Codex 续跑助手 V2.lnk");
        if (File.Exists(path)) return;

        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true));
        dynamic shortcut = shell.CreateShortcut(path);
        shortcut.TargetPath = exe;
        shortcut.WorkingDirectory = Path.GetDirectoryName(exe);
        shortcut.IconLocation = exe + ",0";
        shortcut.Description = "打开 Codex 续跑助手 V2";
        shortcut.Save();
    }

    // Publish a complete directory in one rename, even on concurrent first use.
    static string Unpack()
    {
        var assembly = Assembly.GetExecutingAssembly();
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                                "CodexQuotaResumer", "app");
        var app = Path.Combine(root, assembly.ManifestModule.ModuleVersionId.ToString("N"));
        if (Directory.Exists(app)) return app;

        var stage = Path.Combine(root, Guid.NewGuid().ToString("N") + ".tmp");
        Directory.CreateDirectory(stage);
        try
        {
            using (var stream = assembly.GetManifestResourceStream("app.zip"))
            using (var zip = new ZipArchive(stream, ZipArchiveMode.Read))
                zip.ExtractToDirectory(stage);
            try { Directory.Move(stage, app); }
            catch (IOException) { if (!Directory.Exists(app)) throw; }
        }
        finally
        {
            if (Directory.Exists(stage)) Directory.Delete(stage, true);
        }
        return app;
    }

    [STAThread]
    static int Main(string[] args)
    {
        bool check = args.Length == 1 && args[0] == "--self-test";
        try
        {
            var app = Unpack();
            if (args.Length == 0)
            {
                try
                {
                    CreateDesktopShortcut(
                        Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                        Assembly.GetExecutingAssembly().Location);
                }
                catch (Exception)
                {
                    MessageBox.Show("无法创建桌面快捷方式。仍可从 EXE 或托盘打开面板。", "Codex 续跑助手");
                }
            }
            var shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            var start = new ProcessStartInfo {
                FileName = shell,
                WorkingDirectory = app,
                Arguments = "-NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File \""
                    + Path.Combine(app, "watch-codex.ps1") + "\" -Bundled"
                    + (check ? " -SelfTest -Hidden" : args.Length == 1 && args[0] == "--hidden" ? " -Hidden" : ""),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardError = true
            };
            using (var child = Process.Start(start))
            {
                string error = child.StandardError.ReadToEnd();
                child.WaitForExit();
                if (child.ExitCode != 0)
                    throw new Exception("界面启动失败，请确认系统允许 Windows PowerShell 5.1 运行脚本。\n" + error);
            }
            return 0;
        }
        catch (Exception ex)
        {
            if (!check) MessageBox.Show(ex.Message, "Codex 续跑助手", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
