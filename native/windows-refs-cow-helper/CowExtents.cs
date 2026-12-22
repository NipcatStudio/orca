using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using Microsoft.Win32.SafeHandles;

internal static class CowExtents
{
    private sealed class Extent { internal long Start, End, Lcn; }
    private static List<Extent> Read(SafeFileHandle handle) {
        List<Extent> result = new List<Extent>();
        long start = 0;
        while (true) {
            byte[] input = BitConverter.GetBytes(start), output = new byte[65536]; uint returned;
            bool ok = Win32.DeviceIoControl(handle, 0x00090073, input, 8, output, (uint)output.Length, out returned, IntPtr.Zero);
            int error = ok ? 0 : System.Runtime.InteropServices.Marshal.GetLastWin32Error();
            if (!ok && error == 38) break;
            if (!ok && error != 234) throw new Win32Exception(error);
            if (returned < 16) throw new IOException("Invalid retrieval pointers");
            uint count = BitConverter.ToUInt32(output, 0);
            if (16L + count * 16L > returned) throw new IOException("Truncated retrieval pointers");
            long vcn = BitConverter.ToInt64(output, 8);
            for (int i = 0; i < count; i++) {
                long next = BitConverter.ToInt64(output, 16 + i * 16), lcn = BitConverter.ToInt64(output, 24 + i * 16);
                if (next <= vcn) throw new IOException("Invalid extent order");
                result.Add(new Extent { Start = vcn, End = next, Lcn = lcn }); vcn = next;
            }
            if (ok) break;
            if (vcn <= start) throw new IOException("Retrieval pointers made no progress");
            start = vcn;
        }
        return result;
    }
    internal static object Inspect(string source, string target, long cluster) {
        using (SafeFileHandle a = Win32.Open(source, 0x80000000, 1, 3))
        using (SafeFileHandle b = Win32.Open(target, 0x80000000, 1, 3)) {
            Win32.Info ai, bi; Win32.Check(Win32.GetFileInformationByHandle(a, out ai)); Win32.Check(Win32.GetFileInformationByHandle(b, out bi));
            if (ai.Id == bi.Id) throw new IOException("Source and target share FileID");
            List<Extent> left = Read(a), right = Read(b);
            long shared = 0, limit = ai.Size / cluster; int i = 0, j = 0;
            while (i < left.Count && j < right.Count) {
                Extent x = left[i], y = right[j];
                long from = Math.Max(x.Start, y.Start), to = Math.Min(limit, Math.Min(x.End, y.End));
                if (to > from && x.Lcn >= 0 && y.Lcn >= 0 && x.Lcn + from - x.Start == y.Lcn + from - y.Start) shared += (to - from) * cluster;
                if (x.End <= y.End) i++; else j++;
            }
            return new Evidence { sourcePath = source, targetPath = target, sourceFileId = ai.Id, targetFileId = bi.Id, sharedBytes = shared, alignedBytes = limit * cluster };
        }
    }
    internal sealed class Evidence {
        public string sourcePath, targetPath, sourceFileId, targetFileId;
        public long sharedBytes, alignedBytes;
    }
}
