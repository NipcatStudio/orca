using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static class Win32
{
    internal const uint Reparse = 0x400, Sparse = 0x200, Readonly = 1;
    [StructLayout(LayoutKind.Sequential)] internal struct Time { internal uint Low, High; }
    [StructLayout(LayoutKind.Sequential)] internal struct Info {
        internal uint Attributes; internal Time Creation, Access, Write;
        internal uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
        internal long Size { get { return ((long)SizeHigh << 32) | SizeLow; } }
        internal string Id { get { return Volume + ":" + IdHigh + ":" + IdLow; } }
    }
    [StructLayout(LayoutKind.Sequential)] internal struct Duplicate {
        internal IntPtr Source; internal long SourceOffset, TargetOffset, Count;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern uint GetFileAttributesW(string path);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern bool SetFileAttributesW(string path, uint attrs);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern bool CreateDirectoryW(string path, IntPtr security);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern bool GetVolumePathNameW(string path, StringBuilder volume, uint length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern bool GetVolumeNameForVolumeMountPointW(string path, StringBuilder name, uint length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern bool GetVolumeInformationW(string path, StringBuilder label, uint labelLength, out uint serial, out uint maximum, out uint flags, StringBuilder fs, uint fsLength);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern bool GetDiskFreeSpaceW(string path, out uint sectors, out uint bytes, out uint free, out uint total);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] internal static extern bool GetDiskFreeSpaceExW(string path, out ulong available, out ulong total, out ulong free);
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern bool GetFileTime(SafeFileHandle handle, out Time creation, out Time access, out Time write);
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern bool SetFileTime(SafeFileHandle handle, ref Time creation, ref Time access, ref Time write);
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern bool SetFilePointerEx(SafeFileHandle handle, long distance, out long position, uint method);
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern bool SetEndOfFile(SafeFileHandle handle);
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern bool DeviceIoControl(SafeFileHandle handle, uint code, ref Duplicate input, uint inputSize, IntPtr output, uint outputSize, out uint returned, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError=true)] internal static extern bool DeviceIoControl(SafeFileHandle handle, uint code, byte[] input, uint inputSize, byte[] output, uint outputSize, out uint returned, IntPtr overlapped);
    internal static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    internal static string LongPath(string path) {
        if (path.StartsWith(@"\\?\")) return path;
        path = path.Replace('/', '\\');
        if (!(path.Length >= 3 && path[1] == ':' && path[2] == '\\') && !path.StartsWith(@"\\")) path = Path.GetFullPath(path);
        foreach (string part in path.Split('\\')) if (part == "." || part == "..") throw new IOException("Non-canonical path");
        return path.StartsWith(@"\\") ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
    }
    internal static SafeFileHandle Open(string path, uint access, uint share, uint disposition) {
        SafeFileHandle handle = CreateFileW(LongPath(path), access, share, IntPtr.Zero, disposition, 0x00200000, IntPtr.Zero);
        if (handle.IsInvalid) { int error = Marshal.GetLastWin32Error(); handle.Dispose(); throw new Win32Exception(error); }
        Info info; Check(GetFileInformationByHandle(handle, out info));
        if ((info.Attributes & Reparse) != 0) { handle.Dispose(); throw new IOException("Reparse point refused: " + path); }
        return handle;
    }
    // Pin each ancestor without delete sharing for the duration of a batch.
    internal static void PinParents(string path, System.Collections.Generic.Dictionary<string, SafeFileHandle> pins, bool create) {
        string full = LongPath(path);
        int rootLength = full.StartsWith(@"\\?\UNC\") ? full.IndexOf('\\', full.IndexOf('\\', 8) + 1) + 1 : 7;
        if (rootLength <= 0) throw new IOException("Invalid path root");
        for (int i = rootLength; i < full.Length; i++) {
            if (full[i] != '\\') continue;
            string part = full.Substring(0, i);
            if (pins.ContainsKey(part)) continue;
            uint attrs = GetFileAttributesW(part);
            if (attrs == uint.MaxValue) {
                int error = Marshal.GetLastWin32Error();
                if (!create || (error != 2 && error != 3)) throw new Win32Exception(error);
                Check(CreateDirectoryW(part, IntPtr.Zero)); attrs = GetFileAttributesW(part);
            }
            if ((attrs & Reparse) != 0 || (attrs & 0x10) == 0) throw new IOException("Unsafe ancestor: " + part);
            SafeFileHandle handle = CreateFileW(part, 0x80, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            Info info; Check(GetFileInformationByHandle(handle, out info));
            if ((info.Attributes & Reparse) != 0) { handle.Dispose(); throw new IOException("Reparse ancestor: " + part); }
            pins.Add(part, handle);
        }
    }
}
