using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static class CowClone
{
    private sealed class Sample { internal string Source, Target; internal long Size; }
    internal static object Run(Dictionary<string, object> request) {
        long cluster = Convert.ToInt64(request["clusterSizeBytes"]);
        if (cluster <= 0 || cluster > 1024 * 1024) throw new IOException("Invalid cluster size");
        int completed = 0, total = Convert.ToInt32(request["totalFiles"]);
        long logical = 0, cloned = 0;
        List<Sample> samples = new List<Sample>();
        Dictionary<string, SafeFileHandle> pins = new Dictionary<string, SafeFileHandle>(StringComparer.OrdinalIgnoreCase);
        Stopwatch clock = Stopwatch.StartNew();
        try {
            using (StreamReader reader = new StreamReader(OrcaRefsCowHelper.Text(request, "fileListPath"), Encoding.UTF8)) {
                string line;
                while ((line = reader.ReadLine()) != null) {
                    Dictionary<string, object> row = OrcaRefsCowHelper.Json.Deserialize<Dictionary<string, object>>(line);
                    string source = OrcaRefsCowHelper.Text(row, "sourcePath"), target = OrcaRefsCowHelper.Text(row, "targetPath");
                    Win32.PinParents(source, pins, false); Win32.PinParents(target, pins, true);
                    long size = Clone(source, target, cluster);
                    logical += size; cloned += size / cluster * cluster; completed++;
                    if (size >= cluster) {
                        samples.Add(new Sample { Source = source, Target = target, Size = size });
                        samples.Sort(delegate(Sample a, Sample b) { return b.Size.CompareTo(a.Size); });
                        if (samples.Count > 3) samples.RemoveAt(3);
                    }
                    if (clock.ElapsedMilliseconds >= 200 || completed == total) {
                        OrcaRefsCowHelper.Emit(new { type = "progress", protocolVersion = 1, stage = "cloning", completedFiles = completed, totalFiles = total, logicalBytes = logical, clonedBytes = cloned }); clock.Restart();
                    }
                }
            }
            if (completed != total) throw new IOException("File list count mismatch");
            List<object> evidence = new List<object>();
            foreach (Sample sample in samples) {
                CowExtents.Evidence check = (CowExtents.Evidence)CowExtents.Inspect(sample.Source, sample.Target, cluster);
                if (check.sharedBytes < check.alignedBytes) throw new IOException("Physical extent sharing verification failed: " + sample.Target);
                evidence.Add(check);
            }
            return new { completedFiles = completed, logicalBytes = logical, clonedBytes = cloned, extentSamples = evidence };
        } finally { foreach (SafeFileHandle pin in pins.Values) pin.Dispose(); }
    }
    private static long Clone(string source, string target, long cluster) {
        Win32.Info before, after;
        // Exclude writers while the source is cloned, and also check after the handle closes.
        using (SafeFileHandle input = Win32.Open(source, 0x80000000, 1, 3))
        using (SafeFileHandle output = Win32.Open(target, 0xC0000000, 0, 1)) {
            Win32.Check(Win32.GetFileInformationByHandle(input, out before));
            long position; uint returned;
            if ((before.Attributes & Win32.Sparse) != 0) Win32.Check(Win32.DeviceIoControl(output, 0x000900C4, null, 0, null, 0, out returned, IntPtr.Zero));
            Win32.Check(Win32.SetFilePointerEx(output, before.Size, out position, 0)); Win32.Check(Win32.SetEndOfFile(output));
            long aligned = before.Size / cluster * cluster, chunkLimit = (1L << 30) / cluster * cluster;
            for (long offset = 0; offset < aligned;) {
                long count = Math.Min(chunkLimit, aligned - offset);
                Win32.Duplicate duplicate = new Win32.Duplicate { Source = input.DangerousGetHandle(), SourceOffset = offset, TargetOffset = offset, Count = count };
                Win32.Check(Win32.DeviceIoControl(output, 0x00098344, ref duplicate, (uint)Marshal.SizeOf(typeof(Win32.Duplicate)), IntPtr.Zero, 0, out returned, IntPtr.Zero)); offset += count;
            }
            if (aligned < before.Size) {
                using (FileStream from = new FileStream(input, FileAccess.Read))
                using (FileStream to = new FileStream(output, FileAccess.Write)) {
                    from.Position = aligned; to.Position = aligned;
                    byte[] tail = new byte[(int)(before.Size - aligned)]; int offset = 0;
                    while (offset < tail.Length) { int count = from.Read(tail, offset, tail.Length - offset); if (count == 0) throw new IOException("source_mutated_during_clone: truncated"); offset += count; }
                    to.Write(tail, 0, tail.Length); to.Flush();
                    PreserveTimes(input, output);
                    Win32.Check(Win32.GetFileInformationByHandle(input, out after)); AssertUnchanged(before, after);
                }
            } else {
                PreserveTimes(input, output);
                Win32.Check(Win32.GetFileInformationByHandle(input, out after)); AssertUnchanged(before, after);
            }
        }
        using (SafeFileHandle input = Win32.Open(source, 0x80000000, 1, 3)) { Win32.Check(Win32.GetFileInformationByHandle(input, out after)); AssertUnchanged(before, after); }
        if ((before.Attributes & Win32.Readonly) != 0) Win32.Check(Win32.SetFileAttributesW(Win32.LongPath(target), Win32.Readonly));
        return before.Size;
    }
    private static void PreserveTimes(SafeFileHandle input, SafeFileHandle output) {
        Win32.Time creation, access, write; Win32.Check(Win32.GetFileTime(input, out creation, out access, out write)); Win32.Check(Win32.SetFileTime(output, ref creation, ref access, ref write));
    }
    private static void AssertUnchanged(Win32.Info before, Win32.Info after) {
        if (before.Size != after.Size || before.Write.Low != after.Write.Low || before.Write.High != after.Write.High || before.Id != after.Id) throw new IOException("source_mutated_during_clone");
    }
}
