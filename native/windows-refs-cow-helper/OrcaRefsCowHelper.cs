using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

internal static class OrcaRefsCowHelper
{
    internal static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };
    internal static void Emit(object value) { Console.WriteLine(Json.Serialize(value)); Console.Out.Flush(); }
    internal static string Text(Dictionary<string, object> value, string key) { return (string)value[key]; }
    private static int Main(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            if (args.Length != 2) throw new ArgumentException("Expected --probe|--clone|--inspect request.json");
            Dictionary<string, object> request = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(args[1], Encoding.UTF8));
            object result;
            if (args[0] == "--probe") result = Probe(Text(request, "sourcePath"), Text(request, "targetPath"));
            else if (args[0] == "--clone") result = CowClone.Run(request);
            else if (args[0] == "--inspect") result = CowExtents.Inspect(Text(request, "sourcePath"), Text(request, "targetPath"), Convert.ToInt64(request["clusterSizeBytes"]));
            else throw new ArgumentException("Unknown operation");
            Emit(new { type = "result", protocolVersion = 1, result = result }); return 0;
        } catch (Exception error) {
            Win32Exception native = error as Win32Exception;
            Emit(new { type = "error", protocolVersion = 1, code = error.Message.StartsWith("source_mutated_during_clone") ? "source_mutated_during_clone" : "refs_cow_helper_failed", message = error.Message, win32Error = native == null ? 0 : native.NativeErrorCode });
            return 1;
        }
    }
    internal sealed class Volume {
        internal string Guid, FileSystem; internal uint Flags; internal long Cluster; internal ulong Free;
    }
    internal static Volume GetVolume(string path) {
        string current = Win32.LongPath(path);
        while (Win32.GetFileAttributesW(current) == uint.MaxValue) {
            int error = System.Runtime.InteropServices.Marshal.GetLastWin32Error();
            if (error != 2 && error != 3) throw new Win32Exception(error);
            int slash = current.LastIndexOf('\\');
            if (slash < 6) throw new IOException("No existing ancestor");
            current = current.Substring(0, slash);
            if (current.EndsWith(":")) current += "\\";
        }
        StringBuilder mount = new StringBuilder(32768), guid = new StringBuilder(128), fs = new StringBuilder(256);
        Win32.Check(Win32.GetVolumePathNameW(current, mount, (uint)mount.Capacity));
        Win32.Check(Win32.GetVolumeNameForVolumeMountPointW(mount.ToString(), guid, (uint)guid.Capacity));
        uint serial, maximum, flags, sectors, bytes, freeClusters, totalClusters;
        Win32.Check(Win32.GetVolumeInformationW(mount.ToString(), null, 0, out serial, out maximum, out flags, fs, (uint)fs.Capacity));
        Win32.Check(Win32.GetDiskFreeSpaceW(mount.ToString(), out sectors, out bytes, out freeClusters, out totalClusters));
        ulong available, total, free;
        Win32.Check(Win32.GetDiskFreeSpaceExW(mount.ToString(), out available, out total, out free));
        return new Volume { Guid = guid.ToString(), FileSystem = fs.ToString(), Flags = flags, Cluster = (long)sectors * bytes, Free = available };
    }
    internal static object Probe(string source, string target) {
        Volume a = GetVolume(source), b = GetVolume(target);
        bool same = String.Equals(a.Guid, b.Guid, StringComparison.OrdinalIgnoreCase);
        bool refs = String.Equals(a.FileSystem, "ReFS", StringComparison.OrdinalIgnoreCase);
        bool clones = (a.Flags & 0x08000000) != 0 && (b.Flags & 0x08000000) != 0;
        return new { sameVolume = same, isRefs = refs, supportsBlockCloning = clones, sourceVolumeGuid = a.Guid, targetVolumeGuid = b.Guid, fileSystemName = a.FileSystem, clusterSizeBytes = a.Cluster, freeBytes = b.Free, reason = !same ? "cross-volume" : !refs ? "source-not-refs" : !clones ? "block-cloning-unavailable" : null };
    }
}
