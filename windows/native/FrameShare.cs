// FrameShare.exe: opens the Windows share sheet for one file.
// Electron has no share-sheet API on Windows, so Frame runs this helper. A tiny,
// nearly invisible window owns the DataTransferManager request and stays alive
// until the share is handed off. Built by scripts/build-native.mjs with the C#
// compiler that ships with Windows (.NET Framework 4.x); no SDK needed.
//
// Usage: FrameShare.exe <file> [x y]   (x, y in physical screen pixels)
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Windows.Forms;
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;

[ComImport, Guid("3A3DCD6C-3EAB-43DC-BCDE-45671CE800C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDataTransferManagerInterop
{
    [return: MarshalAs(UnmanagedType.IInspectable)]
    object GetForWindow([In] IntPtr appWindow, [In] ref Guid riid);
    void ShowShareUIForWindow(IntPtr appWindow);
}

static class FrameShare
{
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    // The share sheet only opens for the foreground window. Frame starts this helper
    // right after the Share click, so Windows lets it take the foreground.
    static void TakeForeground(IntPtr window)
    {
        if (GetForegroundWindow() != window) SetForegroundWindow(window);
    }

    static readonly Guid DataTransferManagerIID = new Guid("a5caee9b-8708-49d1-8d36-67d25a8da00c");

    // System.Runtime.WindowsRuntime (AsTask) needs the unified Windows.winmd, which only
    // ships with the Windows SDK, so wait on the operation directly.
    static T Wait<T>(Windows.Foundation.IAsyncOperation<T> operation)
    {
        while (operation.Status == Windows.Foundation.AsyncStatus.Started) System.Threading.Thread.Sleep(5);
        if (operation.Status != Windows.Foundation.AsyncStatus.Completed)
            throw operation.ErrorCode ?? new InvalidOperationException("The file could not be opened.");
        return operation.GetResults();
    }

    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length < 1)
        {
            Console.Error.WriteLine("usage: FrameShare.exe <file> [x y]");
            return 2;
        }
        SetProcessDPIAware();
        string path;
        StorageFile file;
        try
        {
            path = Path.GetFullPath(args[0]);
            file = Wait(StorageFile.GetFileFromPathAsync(path));
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 3;
        }

        var form = new Form
        {
            FormBorderStyle = FormBorderStyle.None,
            ShowInTaskbar = false,
            StartPosition = FormStartPosition.Manual,
            Size = new Size(1, 1),
            Opacity = 0.01,
            TopMost = true,
            Text = "Frame Share"
        };
        int x, y;
        if (args.Length >= 3 && int.TryParse(args[1], out x) && int.TryParse(args[2], out y))
            form.Location = new Point(x, y);
        else
            form.StartPosition = FormStartPosition.CenterScreen;

        bool chosen = false;
        int ticks = 0;
        int exitCode = 0;
        form.Shown += delegate
        {
            try
            {
                form.Activate();
                TakeForeground(form.Handle);
                var interop = (IDataTransferManagerInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(DataTransferManager));
                Guid iid = DataTransferManagerIID;
                var manager = (DataTransferManager)interop.GetForWindow(form.Handle, ref iid);
                manager.DataRequested += delegate (DataTransferManager sender, DataRequestedEventArgs e)
                {
                    DataPackage data = e.Request.Data;
                    data.Properties.Title = Path.GetFileName(path);
                    data.SetStorageItems(new List<IStorageItem> { file });
                };
                manager.TargetApplicationChosen += delegate { chosen = true; };
                interop.ShowShareUIForWindow(form.Handle);
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error.Message);
                exitCode = 4;
                form.Close();
            }
        };

        // Stay alive while the sheet is open, and long enough for the target app to read the file.
        var timer = new System.Windows.Forms.Timer { Interval = 1000 };
        timer.Tick += delegate
        {
            ticks++;
            if ((chosen && ticks > 45) || ticks > 300) form.Close();
        };
        timer.Start();
        Application.Run(form);
        return exitCode;
    }
}
