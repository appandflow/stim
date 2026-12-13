using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal static class WindowsFrames
{
    delegate bool Visitor(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visitor, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
    static bool Shown(IntPtr hwnd) { return (GetWindowLong(hwnd, -16) & 0x10000000) != 0; }
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr child);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Rectangle rect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int size);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Point point);
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hwnd, ref Point point);
    [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr parent, Point point, uint flags);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiInfo info);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr w, IntPtr l);

    [StructLayout(LayoutKind.Sequential)]
    struct GuiInfo
    {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public Rectangle caretRect;
    }

    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly Stream Output = Console.OpenStandardOutput();
    static readonly object Gate = new object();
    static Process app;
    static IntPtr current, pinned, pressed;
    static string session, inventory, stalled;
    static int fps, edge;
    static bool button;
    static uint mouseDown;
    static int mouseMask;

    static bool Owned(IntPtr hwnd)
    {
        int pid;
        return hwnd != IntPtr.Zero && GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == app.Id && !app.HasExited;
    }

    static bool Target(IntPtr hwnd)
    {
        return Owned(current) && Owned(hwnd) && (hwnd == current || IsChild(current, hwnd));
    }

    static uint Id(IntPtr hwnd) { return unchecked((uint)hwnd.ToInt64()); }

    static void Write(byte kind, byte[] data, int width = 0, int height = 0)
    {
        int length = data.Length + (kind == 1 ? 5 : 1);
        byte[] header = BitConverter.GetBytes(IPAddress.HostToNetworkOrder(length));
        Output.Write(header, 0, 4);
        Output.WriteByte(kind);
        if (kind == 1)
        {
            Output.WriteByte((byte)(width >> 8));
            Output.WriteByte((byte)width);
            Output.WriteByte((byte)(height >> 8));
            Output.WriteByte((byte)height);
        }
        Output.Write(data, 0, data.Length);
        Output.Flush();
    }

    static void Notice(object value) { Write(2, Encoding.UTF8.GetBytes(Json.Serialize(value))); }

    static void Stall(string reason)
    {
        if (stalled == reason) return;
        stalled = reason;
        Notice(new { stalled = reason });
    }

    static List<IntPtr> Windows()
    {
        var list = new List<IntPtr>();
        EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
            Rectangle rect;
            if (Owned(hwnd) && Shown(hwnd) && !IsIconic(hwnd) &&
                GetClientRect(hwnd, out rect) && rect.Width > 0 && rect.Height > 0) list.Add(hwnd);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    static object Describe(IntPtr hwnd)
    {
        Rectangle rect;
        var title = new StringBuilder(256);
        if (!Owned(hwnd) || !GetClientRect(hwnd, out rect)) return null;
        GetWindowText(hwnd, title, title.Capacity);
        return new { id = Id(hwnd), title = title.ToString(), frame = new { x = 0, y = 0, width = rect.Width, height = rect.Height } };
    }

    static void Capture()
    {
        var windows = Windows();
        if (!windows.Contains(pinned)) pinned = IntPtr.Zero;
        var next = pinned != IntPtr.Zero ? pinned : windows.FirstOrDefault();
        if (current != next) Release();
        current = next;
        var info = Json.Serialize(new { macosWindows = new {
            current = Describe(current), windows = windows.Select(Describe).Where(w => w != null).ToArray(),
            pinned = pinned != IntPtr.Zero
        } });
        if (info != inventory) Write(2, Encoding.UTF8.GetBytes(info));
        inventory = info;
        Rectangle rect;
        if (!Owned(current) || !GetClientRect(current, out rect) || rect.Width <= 0 || rect.Height <= 0)
        {
            Stall("Waiting for a visible Windows app window. Restore it on the desktop running Stim.");
            return;
        }
        if (!IsWindowVisible(current))
        {
            Stall("Run Stim and the app on the same interactive Windows desktop. A service session cannot render this window.");
            return;
        }
        if (fps == 0) return;
        if ((long)rect.Width * rect.Height > 33554432)
        {
            Stall("Resize the Windows app to capture its window.");
            return;
        }
        using (var bitmap = new Bitmap(rect.Width, rect.Height, PixelFormat.Format24bppRgb))
        using (var graphics = Graphics.FromImage(bitmap))
        {
            var dc = graphics.GetHdc();
            bool captured;
            // Win32 PrintWindow is synchronous and can hang if the window stops responding.
            try
            {
                using (var timeout = new Timer(_ => Environment.Exit(1), null, 5000, Timeout.Infinite))
                    captured = Owned(current) && PrintWindow(current, dc, 3);
            }
            finally { graphics.ReleaseHdc(dc); }
            if (!captured || !Owned(current))
            {
                Stall("Windows could not render this window. Check the app and its desktop session.");
                return;
            }
            double scale = Math.Min(1, (double)edge / Math.Max(rect.Width, rect.Height));
            int width = Math.Max(1, (int)Math.Round(rect.Width * scale));
            int height = Math.Max(1, (int)Math.Round(rect.Height * scale));
            using (var resized = scale < 1 ? new Bitmap(bitmap, width, height) : null)
            using (var bytes = new MemoryStream())
            {
                (resized ?? bitmap).Save(bytes, ImageFormat.Jpeg);
                Stall(null);
                Write(1, bytes.ToArray(), width, height);
            }
        }
    }

    static void Post(IntPtr hwnd, uint message, int w, int l)
    {
        if (!Target(hwnd) || !PostMessage(hwnd, message, new IntPtr(w), new IntPtr(l)))
            throw new InvalidOperationException("Windows refused input to the selected window.");
    }

    static void Release()
    {
        if (!button && Target(pressed)) Post(pressed, mouseDown + 1, 0, lastPoint);
        button = false;
        pressed = IntPtr.Zero;
    }

    static int lastPoint;
    static int Pack(Point p) { return (p.Y << 16) | (p.X & 65535); }

    static void Pointer(Dictionary<string, object> input, bool scroll)
    {
        Rectangle rect;
        if (!GetClientRect(current, out rect)) return;
        var point = new Point((int)(Convert.ToDouble(input["x"]) * (rect.Width - 1)),
                              (int)(Convert.ToDouble(input["y"]) * (rect.Height - 1)));
        if (!ClientToScreen(current, ref point)) return;
        var screen = point;
        var hwnd = current;
        if (pressed != IntPtr.Zero && !scroll) hwnd = pressed;
        else while (Target(hwnd))
        {
            point = screen;
            if (!ScreenToClient(hwnd, ref point)) return;
            var child = ChildWindowFromPointEx(hwnd, point, 7);
            if (child == IntPtr.Zero || child == hwnd) break;
            hwnd = child;
        }
        if (!Target(hwnd)) throw new InvalidOperationException("The pointer is outside the owned app.");
        if (scroll)
        {
            int x = Convert.ToInt32(input["deltaX"]), y = Convert.ToInt32(input["deltaY"]);
            if (y != 0) Post(hwnd, 0x20A, y << 16, Pack(screen));
            if (x != 0) Post(hwnd, 0x20E, -x << 16, Pack(screen));
            return;
        }
        point = screen;
        if (!ScreenToClient(hwnd, ref point)) return;
        lastPoint = Pack(point);
        switch ((string)input["phase"])
        {
            case "down":
                var name = new StringBuilder(128);
                GetClassName(hwnd, name, name.Capacity);
                string which = input.ContainsKey("mouseButton") ? (string)input["mouseButton"] : "left";
                mouseDown = which == "right" ? 0x204u : which == "middle" ? 0x207u : 0x201u;
                mouseMask = which == "right" ? 2 : which == "middle" ? 16 : 1;
                button = which == "left" && (name.ToString().Equals("Button", StringComparison.OrdinalIgnoreCase) ||
                    name.ToString().StartsWith("WindowsForms10.BUTTON.", StringComparison.OrdinalIgnoreCase));
                if (!button) Post(hwnd, input.ContainsKey("clickCount") ? mouseDown + 2 : mouseDown, mouseMask, lastPoint);
                pressed = hwnd;
                break;
            case "move": Post(hwnd, 0x200, pressed == IntPtr.Zero ? 0 : mouseMask, lastPoint); break;
            case "up":
                // WinForms buttons test the global cursor on mouse-up. BM_CLICK activates only this control.
                if (button && GetClientRect(hwnd, out rect) && rect.Contains(point)) Post(hwnd, 0xF5, 0, 0);
                Release();
                break;
        }
    }

    static readonly Dictionary<string, int> Keys = new Dictionary<string, int> {
        {"escape",27}, {"tab",9}, {"return",13}, {"backspace",8},
        {"left",37}, {"up",38}, {"right",39}, {"down",40},
        {"command",17}, {"control",17}, {"shift",16}, {"option",18}
    };

    static void Key(IntPtr hwnd, int key, bool down)
    {
        Post(hwnd, down ? 0x100u : 0x101u, key, down ? 1 : unchecked((int)0xC0000001));
    }

    static void Keyboard(Dictionary<string, object> input)
    {
        int pid;
        var info = new GuiInfo { size = Marshal.SizeOf(typeof(GuiInfo)) };
        uint thread = GetWindowThreadProcessId(current, out pid);
        var hwnd = thread != 0 && GetGUIThreadInfo(thread, ref info) && Target(info.focus) ? info.focus : current;
        if (input.ContainsKey("text"))
        {
            foreach (char c in (string)input["text"])
            {
                if (c >= 32) Post(hwnd, 0x102, c, 1);
                else
                {
                    int vk = c == '\n' ? 13 : c;
                    Key(hwnd, vk, true);
                    Key(hwnd, vk, false);
                }
            }
            return;
        }
        var key = (string)input["key"];
        int code = key.Length == 1 ? char.ToUpperInvariant(key[0]) : Keys[key];
        var modifiers = ((System.Collections.IEnumerable)input["modifiers"]).Cast<string>().Select(m => Keys[m]).Distinct().ToArray();
        foreach (int modifier in modifiers) Key(hwnd, modifier, true);
        Key(hwnd, code, true);
        Key(hwnd, code, false);
        foreach (int modifier in modifiers.Reverse()) Key(hwnd, modifier, false);
    }

    static void Command(Dictionary<string, object> input)
    {
        if (input.ContainsKey("fps"))
        {
            fps = Convert.ToInt32(input["fps"]);
            edge = Convert.ToInt32(input["maxEdge"]);
        }
        else if (input.ContainsKey("control"))
        {
            var control = (Dictionary<string, object>)input["control"];
            Release();
            pinned = IntPtr.Zero;
            session = (bool)control["enabled"] ? (string)control["session"] : null;
            Capture();
        }
        else if (session != null && input.ContainsKey("controlSession") && session == (string)input["controlSession"])
        {
            string kind = (string)input["input"];
            if (kind == "window")
            {
                var id = input["window"];
                var selected = id == null ? IntPtr.Zero : Windows().Find(w => Id(w) == Convert.ToUInt32(id));
                if (id != null && selected == IntPtr.Zero) throw new InvalidOperationException("Select a current window of the owned Windows app.");
                pinned = selected;
                Capture();
                return;
            }
            if (!Owned(current) || !IsWindowVisible(current) || IsIconic(current))
                throw new InvalidOperationException("The selected Windows app window is unavailable.");
            if (kind == "touch" || kind == "scroll") Pointer(input, kind == "scroll");
            if (kind == "text" || kind == "key") Keyboard(input);
        }
    }

    static void Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        app = Process.GetProcessById(int.Parse(args[1]));
        if (app.Handle == IntPtr.Zero || app.StartTime.ToFileTimeUtc().ToString() != args[2] ||
            !String.Equals(app.MainModule.FileName, args[3], StringComparison.OrdinalIgnoreCase))
        {
            Notice(new { error = "The Windows app process changed." });
            return;
        }
        var reader = new Thread(delegate() {
            SetThreadDpiAwarenessContext(new IntPtr(-4));
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                lock (Gate)
                {
                    var command = Json.Deserialize<Dictionary<string, object>>(line);
                    object id;
                    bool confirm = command.TryGetValue("id", out id);
                    try
                    {
                        Command(command);
                        if (confirm) Notice(new { inputReply = new { id } });
                    }
                    catch (InvalidOperationException error)
                    {
                        if (confirm) Notice(new { inputReply = new { id, error = error.Message } });
                        Notice(new { inputError = error.Message, controlSession = session });
                    }
                }
            }
            Environment.Exit(0);
        });
        reader.IsBackground = true;
        reader.Start();
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        while (!app.HasExited)
        {
            var elapsed = Stopwatch.StartNew();
            int interval;
            lock (Gate)
            {
                if (fps > 0 || session != null) Capture();
                interval = fps > 0 ? 1000 / fps : 100;
            }
            Thread.Sleep(Math.Max(1, interval - (int)elapsed.ElapsedMilliseconds));
        }
    }
}
