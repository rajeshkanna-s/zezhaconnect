using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

internal static class ZezhInput {
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;

    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_XDOWN = 0x0080;
    private const uint MOUSEEVENTF_XUP = 0x0100;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x1000;

    private const uint XBUTTON1 = 0x0001;
    private const uint XBUTTON2 = 0x0002;

    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;

    private const uint MAPVK_VK_TO_VSC = 0;
    private const uint MONITOR_DEFAULTTOPRIMARY = 1;
    private const uint MONITORINFOF_PRIMARY = 1;

    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MONITORINFOEX {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT {
        public int dx;
        public int dy;
        public int mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT {
        public uint type;
        public InputUnion u;
    }

    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    private static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFOEX lpmi);

    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

    private const uint SPI_GETDESKWALLPAPER = 0x0073;
    private const uint SPI_SETDESKWALLPAPER = 0x0014;
    private const uint SPIF_SENDCHANGE = 0x0002;

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool SystemParametersInfoW(uint uiAction, uint uiParam, System.Text.StringBuilder pvParam, uint fWinIni);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool SystemParametersInfoW(uint uiAction, uint uiParam, string pvParam, uint fWinIni);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    private static readonly int InputSize = Marshal.SizeOf(typeof(INPUT));
    private static readonly HashSet<int> HeldKeys = new HashSet<int>();
    private static readonly HashSet<int> HeldButtons = new HashSet<int>();
    private static readonly INPUT[] SingleInput = new INPUT[1];

    private static void EnableDpiAwareness() {
        try {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        } catch {}
        try {
            SetProcessDPIAware();
        } catch {}
    }

    private static void SendMouse(uint flags, int mouseData = 0) {
        SingleInput[0].type = INPUT_MOUSE;
        SingleInput[0].u.mi = new MOUSEINPUT {
            dx = 0,
            dy = 0,
            mouseData = mouseData,
            dwFlags = flags,
            time = 0,
            dwExtraInfo = IntPtr.Zero
        };
        SendInput(1, SingleInput, InputSize);
    }

    private static void SendMouseButton(int button, bool down) {
        uint flag = 0;
        int data = 0;
        switch (button) {
            case 0: flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; break;
            case 1: flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; break;
            case 2: flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; break;
            case 3: flag = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; data = (int)XBUTTON1; break;
            case 4: flag = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; data = (int)XBUTTON2; break;
            default: return;
        }
        if (down) HeldButtons.Add(button);
        else HeldButtons.Remove(button);
        SendMouse(flag, data);
    }

    private static void SendVk(ushort vk, bool ext, bool down) {
        ushort scan = (ushort)(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC) & 0xFF);
        uint flags = 0;
        if (ext) flags |= KEYEVENTF_EXTENDEDKEY;
        if (!down) flags |= KEYEVENTF_KEYUP;

        SingleInput[0].type = INPUT_KEYBOARD;
        SingleInput[0].u.ki = new KEYBDINPUT {
            wVk = vk,
            wScan = scan,
            dwFlags = flags,
            time = 0,
            dwExtraInfo = IntPtr.Zero
        };
        SendInput(1, SingleInput, InputSize);

        int keyTag = (vk << 1) | (ext ? 1 : 0);
        if (down) HeldKeys.Add(keyTag);
        else HeldKeys.Remove(keyTag);
    }

    private static void SendUnicodeChar(ushort codeUnit) {
        INPUT[] inputs = new INPUT[2];
        inputs[0].type = INPUT_KEYBOARD;
        inputs[0].u.ki = new KEYBDINPUT {
            wVk = 0, wScan = codeUnit, dwFlags = KEYEVENTF_UNICODE, time = 0, dwExtraInfo = IntPtr.Zero
        };
        inputs[1].type = INPUT_KEYBOARD;
        inputs[1].u.ki = new KEYBDINPUT {
            wVk = 0, wScan = codeUnit, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time = 0, dwExtraInfo = IntPtr.Zero
        };
        SendInput(2, inputs, InputSize);
    }

    private static void ReleaseAll() {
        foreach (int b in new List<int>(HeldButtons)) SendMouseButton(b, false);
        HeldButtons.Clear();
        foreach (int tag in new List<int>(HeldKeys)) {
            SendVk((ushort)(tag >> 1), (tag & 1) == 1, false);
        }
        HeldKeys.Clear();
        int[] mods = new int[] { 160, 161, 162, 163, 164, 165, 91, 92 };
        foreach (int vk in mods) {
            SendVk((ushort)vk, vk == 163 || vk == 165 || vk == 91 || vk == 92, false);
        }
    }

    private static void PrintScreenInfo() {
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);

        MONITORINFOEX mi = new MONITORINFOEX();
        mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
        IntPtr hMon = MonitorFromPoint(new POINT { X = 0, Y = 0 }, MONITOR_DEFAULTTOPRIMARY);
        if (GetMonitorInfoW(hMon, ref mi)) {
            int px = mi.rcMonitor.Left;
            int py = mi.rcMonitor.Top;
            int pw = mi.rcMonitor.Right - mi.rcMonitor.Left;
            int ph = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
            Console.WriteLine(string.Format("SCREEN {0} {1} {2} {3} {4} {5} {6} {7}", vx, vy, vw, vh, px, py, pw, ph));
        } else {
            Console.WriteLine(string.Format("SCREEN {0} {1} {2} {3} {0} {1} {2} {3}", vx, vy, vw, vh));
        }
        Console.Out.Flush();
    }

    private static void PrintMonitors() {
        List<string> items = new List<string>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr hMon, IntPtr hdc, ref RECT rc, IntPtr data) => {
            MONITORINFOEX mi = new MONITORINFOEX();
            mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
            if (GetMonitorInfoW(hMon, ref mi)) {
                int x = mi.rcMonitor.Left;
                int y = mi.rcMonitor.Top;
                int w = mi.rcMonitor.Right - mi.rcMonitor.Left;
                int h = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
                int primary = (mi.dwFlags & MONITORINFOF_PRIMARY) != 0 ? 1 : 0;
                items.Add(string.Format("{0},{1},{2},{3},{4},{5}", x, y, w, h, primary, mi.szDevice));
            }
            return true;
        }, IntPtr.Zero);
        Console.WriteLine("MONITORS " + string.Join(";", items));
        Console.Out.Flush();
    }

    private static void SendCombo(string[] parts, int startIndex) {
        List<int> pressed = new List<int>();
        for (int i = startIndex; i < parts.Length; i++) {
            string[] pair = parts[i].Split(',');
            ushort vk;
            if (pair.Length < 1 || !ushort.TryParse(pair[0], out vk) || vk == 0) continue;
            bool ext = pair.Length >= 2 && pair[1] == "1";
            SendVk(vk, ext, true);
            pressed.Add((vk << 1) | (ext ? 1 : 0));
        }
        for (int i = pressed.Count - 1; i >= 0; i--) {
            SendVk((ushort)(pressed[i] >> 1), (pressed[i] & 1) == 1, false);
        }
    }

    private static int Main(string[] args) {
        EnableDpiAwareness();
        try {
            Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.AboveNormal;
        } catch {}

        if (args.Length > 0 && args[0] == "--selftest") {
            POINT pt;
            GetCursorPos(out pt);
            Console.WriteLine("INPUT_SIZE=" + InputSize);
            Console.WriteLine("CURSOR=" + pt.X + "," + pt.Y);
            PrintScreenInfo();
            PrintMonitors();
            return InputSize == 40 ? 0 : 1;
        }

        Console.WriteLine("READY " + InputSize);
        Console.Out.Flush();

        string line;
        while ((line = Console.ReadLine()) != null) {
            if (line.Length == 0) continue;
            // Zero-allocation fast path for high-frequency mouse moves: "M <x> <y>"
            if (line.Length >= 5 && line[0] == 'M' && line[1] == ' ') {
                int sp = line.IndexOf(' ', 2);
                if (sp > 2) {
                    int x = 0, y = 0;
                    bool negX = false, negY = false, ok = true;
                    int i = 2;
                    if (line[i] == '-') { negX = true; i++; }
                    if (i >= sp) ok = false;
                    for (; i < sp; i++) {
                        int d = line[i] - '0';
                        if ((uint)d > 9) { ok = false; break; }
                        x = x * 10 + d;
                    }
                    i = sp + 1;
                    if (i >= line.Length) ok = false;
                    else if (line[i] == '-') { negY = true; i++; }
                    if (i >= line.Length) ok = false;
                    for (; i < line.Length; i++) {
                        int d = line[i] - '0';
                        if ((uint)d > 9) { ok = false; break; }
                        y = y * 10 + d;
                    }
                    if (ok) {
                        SetCursorPos(negX ? -x : x, negY ? -y : y);
                        continue;
                    }
                }
            }
            string[] p = line.Split(' ');
            string cmd = p[0];
            try {
                if (cmd == "M" && p.Length >= 3) {
                    int x, y;
                    if (int.TryParse(p[1], out x) && int.TryParse(p[2], out y)) SetCursorPos(x, y);
                } else if (cmd == "D" && p.Length >= 4) {
                    int btn, x, y;
                    if (int.TryParse(p[1], out btn) && int.TryParse(p[2], out x) && int.TryParse(p[3], out y)) {
                        SetCursorPos(x, y);
                        SendMouseButton(btn, true);
                    }
                } else if (cmd == "U" && p.Length >= 4) {
                    int btn, x, y;
                    if (int.TryParse(p[1], out btn) && int.TryParse(p[2], out x) && int.TryParse(p[3], out y)) {
                        SetCursorPos(x, y);
                        SendMouseButton(btn, false);
                    }
                } else if (cmd == "W" && p.Length >= 2) {
                    int dy;
                    if (int.TryParse(p[1], out dy) && dy != 0) SendMouse(MOUSEEVENTF_WHEEL, dy);
                    if (p.Length >= 3) {
                        int dx;
                        if (int.TryParse(p[2], out dx) && dx != 0) SendMouse(MOUSEEVENTF_HWHEEL, dx);
                    }
                } else if (cmd == "KD" && p.Length >= 2) {
                    ushort vk;
                    if (ushort.TryParse(p[1], out vk) && vk != 0) {
                        SendVk(vk, p.Length >= 3 && p[2] == "1", true);
                    }
                } else if (cmd == "KU" && p.Length >= 2) {
                    ushort vk;
                    if (ushort.TryParse(p[1], out vk) && vk != 0) {
                        SendVk(vk, p.Length >= 3 && p[2] == "1", false);
                    }
                } else if (cmd == "UNI" && p.Length >= 2) {
                    ushort cu;
                    if (ushort.TryParse(p[1], out cu) && cu != 0) SendUnicodeChar(cu);
                } else if (cmd == "COMBO" && p.Length >= 2) {
                    SendCombo(p, 1);
                } else if (cmd == "R") {
                    ReleaseAll();
                } else if (cmd == "SCREEN") {
                    PrintScreenInfo();
                } else if (cmd == "MONITORS") {
                    PrintMonitors();
                } else if (cmd == "WP_GET") {
                    var sb = new System.Text.StringBuilder(512);
                    SystemParametersInfoW(SPI_GETDESKWALLPAPER, (uint)sb.Capacity, sb, 0);
                    Console.WriteLine("WP " + sb.ToString());
                    Console.Out.Flush();
                } else if (cmd == "WP_SET") {
                    string wp = line.Length > 7 ? line.Substring(7) : "";
                    SystemParametersInfoW(SPI_SETDESKWALLPAPER, 0, wp, SPIF_SENDCHANGE);
                } else if (cmd == "PING") {
                    Console.WriteLine("PONG");
                    Console.Out.Flush();
                }
            } catch {}
        }
        return 0;
    }
}
