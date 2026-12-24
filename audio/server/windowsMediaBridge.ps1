$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class DeskThingDispatchProperty
{
    // Resolve each name against its current COM object; no playback state or
    // cross-object DISPID is cached. Arguments follow COM's reverse ordering.
    // https://learn.microsoft.com/en-us/windows/win32/api/oaidl/nf-oaidl-idispatch-getidsofnames
    // https://learn.microsoft.com/en-us/windows/win32/api/oaidl/nf-oaidl-idispatch-invoke
    public static object CallNamed(object target, string name, object[] arguments)
    {
        if (arguments == null) throw new ArgumentNullException("arguments");
        const short flags = 1;
        var dispatch = (IDispatch)target;
        var interfaceId = Guid.Empty;
        var ids = new int[1];
        Marshal.ThrowExceptionForHR(dispatch.GetIDsOfNames(ref interfaceId, new[] { name }, 1, 0, ids));
        var variantSize = IntPtr.Size == 8 ? 24 : 16;
        var argumentCount = arguments.Length;
        var parameters = new System.Runtime.InteropServices.ComTypes.DISPPARAMS();
        var result = Marshal.AllocCoTaskMem(variantSize);
        var values = IntPtr.Zero;
        try
        {
            for (var index = 0; index < variantSize; index++) Marshal.WriteByte(result, index, 0);
            if (argumentCount > 0)
            {
                values = Marshal.AllocCoTaskMem(variantSize * argumentCount);
                for (var index = 0; index < variantSize * argumentCount; index++) Marshal.WriteByte(values, index, 0);
                for (var index = 0; index < argumentCount; index++)
                    Marshal.GetNativeVariantForObject(arguments[argumentCount - 1 - index], IntPtr.Add(values, index * variantSize));
                parameters.rgvarg = values;
                parameters.cArgs = argumentCount;
            }
            var status = dispatch.Invoke(ids[0], ref interfaceId, 0, flags, ref parameters, result, IntPtr.Zero, IntPtr.Zero);
            if (status < 0) throw new COMException(name + " id=" + ids[0] + " flags=" + flags, status);
            return Marshal.GetObjectForNativeVariant(result);
        }
        finally
        {
            if (values != IntPtr.Zero)
            {
                for (var index = 0; index < argumentCount; index++) VariantClear(IntPtr.Add(values, index * variantSize));
                Marshal.FreeCoTaskMem(values);
            }
            VariantClear(result);
            Marshal.FreeCoTaskMem(result);
        }
    }

    [ComImport]
    [Guid("00020400-0000-0000-C000-000000000046")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDispatch
    {
        [PreserveSig] int GetTypeInfoCount(out uint count);
        [PreserveSig] int GetTypeInfo(
            uint index,
            int localeId,
            out System.Runtime.InteropServices.ComTypes.ITypeInfo typeInfo);
        [PreserveSig] int GetIDsOfNames(
            ref Guid interfaceId,
            [MarshalAs(UnmanagedType.LPArray, ArraySubType = UnmanagedType.LPWStr)] string[] names,
            uint nameCount,
            int localeId,
            [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 2)] int[] dispatchIds);
        [PreserveSig] int Invoke(
            int dispatchId,
            ref Guid interfaceId,
            int localeId,
            short flags,
            ref System.Runtime.InteropServices.ComTypes.DISPPARAMS parameters,
            IntPtr result,
            IntPtr exceptionInfo,
            IntPtr argumentError);
    }

    [DllImport("oleaut32.dll")]
    private static extern int VariantClear(IntPtr variant);

    public static object Get(object target, int dispatchId)
    {
        var dispatch = (IDispatch)target;
        var parameters = new System.Runtime.InteropServices.ComTypes.DISPPARAMS();
        var interfaceId = Guid.Empty;
        // Native VariantCopy copies the full VARIANT even for scalar values.
        // Its record union contains two pointers: 24 bytes on x64, 16 on x86.
        // https://learn.microsoft.com/en-us/windows/win32/api/oaidl/ns-oaidl-variant
        var variantSize = IntPtr.Size == 8 ? 24 : 16;
        var result = Marshal.AllocCoTaskMem(variantSize);
        try
        {
            for (var index = 0; index < variantSize; index++) Marshal.WriteByte(result, index, 0);
            var status = dispatch.Invoke(
                dispatchId,
                ref interfaceId,
                0,
                2,
                ref parameters,
                result,
                IntPtr.Zero,
                IntPtr.Zero);
            if (status != 0) Marshal.ThrowExceptionForHR(status);
            return Marshal.GetObjectForNativeVariant(result);
        }
        finally
        {
            VariantClear(result);
            Marshal.FreeCoTaskMem(result);
        }
    }
}

[ComImport, Guid("00000112-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDeskThingOleObject
{
    [PreserveSig] int SetClientSite([MarshalAs(UnmanagedType.Interface)] IDeskThingOleClientSite clientSite);
}

[ComImport, Guid("00000118-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDeskThingOleClientSite
{
    [PreserveSig] int SaveObject();
    [PreserveSig] int GetMoniker(uint assign, uint which, out IntPtr moniker);
    [PreserveSig] int GetContainer(out IntPtr container);
    [PreserveSig] int ShowObject();
    [PreserveSig] int OnShowWindow([MarshalAs(UnmanagedType.Bool)] bool show);
    [PreserveSig] int RequestNewObjectLayout();
}

[ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDeskThingServiceProvider
{
    [PreserveSig] int QueryService(ref Guid service, ref Guid iid, out IntPtr result);
}

[ComImport, Guid("CBB92747-741F-44FE-AB5B-F1A48F3B2A59"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDeskThingWmpRemoteMediaServices
{
    [PreserveSig] int GetServiceType([MarshalAs(UnmanagedType.BStr)] out string serviceType);
    [PreserveSig] int GetApplicationName([MarshalAs(UnmanagedType.BStr)] out string applicationName);
    [PreserveSig] int GetScriptableObject(
        [MarshalAs(UnmanagedType.BStr)] out string name,
        [MarshalAs(UnmanagedType.IDispatch)] out object dispatch);
    [PreserveSig] int GetCustomUIMode([MarshalAs(UnmanagedType.BStr)] out string file);
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class DeskThingWmpRemoteSite : IDeskThingOleClientSite, IDeskThingServiceProvider, IDeskThingWmpRemoteMediaServices
{
    private const int S_OK = 0;
    private const int E_NOTIMPL = unchecked((int)0x80004001);
    private const int E_NOINTERFACE = unchecked((int)0x80004002);
    private static readonly Guid RemoteGuid = new Guid("CBB92747-741F-44FE-AB5B-F1A48F3B2A59");

    public int QueryService(ref Guid service, ref Guid iid, out IntPtr result)
    {
        if (iid == RemoteGuid)
        {
            result = Marshal.GetComInterfaceForObject(this, typeof(IDeskThingWmpRemoteMediaServices));
            return S_OK;
        }
        result = IntPtr.Zero;
        return E_NOINTERFACE;
    }

    public int GetServiceType(out string serviceType) { serviceType = "Remote"; return S_OK; }
    public int GetApplicationName(out string name) { name = "DeskThing"; return S_OK; }
    public int GetScriptableObject(out string name, out object dispatch)
    {
        name = null;
        dispatch = null;
        return E_NOTIMPL;
    }
    public int GetCustomUIMode(out string file) { file = null; return E_NOTIMPL; }
    public int SaveObject() { return E_NOTIMPL; }
    public int GetMoniker(uint assign, uint which, out IntPtr moniker)
    {
        moniker = IntPtr.Zero;
        return E_NOTIMPL;
    }
    public int GetContainer(out IntPtr container)
    {
        container = IntPtr.Zero;
        return E_NOINTERFACE;
    }
    public int ShowObject() { return S_OK; }
    public int OnShowWindow(bool show) { return S_OK; }
    public int RequestNewObjectLayout() { return E_NOTIMPL; }
}

public sealed class DeskThingWmpRemote : IDisposable
{
    private object player;
    private DeskThingWmpRemoteSite site;

    public object Player { get { return player; } }

    public DeskThingWmpRemote()
    {
        site = new DeskThingWmpRemoteSite();
        var type = Type.GetTypeFromCLSID(
            new Guid("6BF52A52-394A-11D3-B153-00C04F79FAA6"),
            true);
        player = Activator.CreateInstance(type);
        try
        {
            var result = ((IDeskThingOleObject)player).SetClientSite(site);
            if (result < 0) Marshal.ThrowExceptionForHR(result);
        }
        catch
        {
            try { Dispose(); } catch { }
            throw;
        }
    }

    internal static void DetachAndRelease(IDeskThingOleObject value, Action release)
    {
        // SetClientSite keeps a reference to our site. Break that relationship
        // before releasing the RCW, including failed remote-mode attempts.
        // https://learn.microsoft.com/windows/win32/api/oleidl/nf-oleidl-ioleobject-setclientsite
        try { value.SetClientSite(null); }
        finally { release(); }
    }

    public void Dispose()
    {
        var value = player;
        player = null;
        try
        {
            if (value != null && Marshal.IsComObject(value))
                DetachAndRelease((IDeskThingOleObject)value, delegate { Marshal.FinalReleaseComObject(value); });
        }
        finally { GC.KeepAlive(site); site = null; }
    }
}

public enum DeskThingAudioSessionState
{
    Inactive = 0,
    Active = 1,
    Expired = 2
}

public sealed class DeskThingAudioSessionSample
{
    public uint ProcessId { get; set; }
    public DeskThingAudioSessionState State { get; set; }
    public float Peak { get; set; }
}

public static class DeskThingCoreAudio
{
    private const uint DeviceStateActive = 0x00000001;
    private const uint ClsctxAll = 23;
    private const int NoSingleProcess = 0x0888000D;
    private static readonly uint OwnProcessId = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    private static string preferredDeviceId;
    private static IMMDeviceEnumerator sharedDeviceEnumerator;
    private static readonly Dictionary<string, SessionBucket> SessionManagers =
        new Dictionary<string, SessionBucket>(StringComparer.Ordinal);
    private static readonly System.Collections.Concurrent.BlockingCollection<Action> Work =
        new System.Collections.Concurrent.BlockingCollection<Action>();
    private static readonly System.Threading.Thread Worker = StartWorker();
    private static readonly DeviceNotifications DeviceEvents = new DeviceNotifications();
    private static int deviceRevision;
    private static int observedDeviceRevision;
    private static bool endpointNotifications;
    private static string observedDefaultDeviceId;
    private static readonly System.Diagnostics.Stopwatch Clock = System.Diagnostics.Stopwatch.StartNew();

    [DllImport("ole32.dll")]
    private static extern int CoInitializeEx(IntPtr reserved, uint concurrency);
    [DllImport("ole32.dll")]
    private static extern void CoUninitialize();

    private static System.Threading.Thread StartWorker()
    {
        var thread = new System.Threading.Thread(delegate()
        {
            var initialized = CoInitializeEx(IntPtr.Zero, 0) >= 0;
            try
            {
                foreach (var action in Work.GetConsumingEnumerable())
                {
                    // Synchronous requests capture their own exceptions. A
                    // failed late-reference cleanup must not kill the worker.
                    try { action(); } catch (COMException) { } catch (InvalidComObjectException) { }
                }
            }
            finally { if (initialized) CoUninitialize(); }
        });
        thread.IsBackground = true;
        thread.Name = "DeskThing Core Audio";
        thread.SetApartmentState(System.Threading.ApartmentState.MTA);
        thread.Start();
        return thread;
    }

    private static T OnWorker<T>(Func<T> action)
    {
        if (System.Threading.Thread.CurrentThread == Worker) return action();
        T result = default(T);
        Exception failure = null;
        using (var completed = new System.Threading.ManualResetEventSlim(false))
        {
            Work.Add(delegate()
            {
                try { result = action(); }
                catch (Exception error) { failure = error; }
                finally { completed.Set(); }
            });
            completed.Wait();
        }
        if (failure != null) throw failure;
        return result;
    }

    [ComImport]
    [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumeratorComObject { }

    [ComImport]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint stateMask, out IMMDeviceCollection devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
        [PreserveSig] int RegisterEndpointNotificationCallback(IDeskThingDeviceNotifications client);
        [PreserveSig] int UnregisterEndpointNotificationCallback(IDeskThingDeviceNotifications client);
    }

    [ComImport]
    [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDeviceCollection
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int Item(uint index, out IMMDevice device);
    }

    [ComImport]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, uint clsctx, IntPtr activationParams,
            [MarshalAs(UnmanagedType.IUnknown)] out object instance);
        [PreserveSig] int OpenPropertyStore(uint access, out IntPtr properties);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetState(out uint state);
    }

    [ComImport]
    [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionManager2
    {
        [PreserveSig] int GetAudioSessionControl(ref Guid sessionGuid, uint flags, out IntPtr control);
        [PreserveSig] int GetSimpleAudioVolume(ref Guid sessionGuid, uint flags, out IntPtr volume);
        [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator enumerator);
        [PreserveSig] int RegisterSessionNotification(IDeskThingSessionNotification notification);
        [PreserveSig] int UnregisterSessionNotification(IDeskThingSessionNotification notification);
        [PreserveSig] int RegisterDuckNotification([MarshalAs(UnmanagedType.LPWStr)] string sessionId, IntPtr notification);
        [PreserveSig] int UnregisterDuckNotification(IntPtr notification);
    }

    [ComImport]
    [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionEnumerator
    {
        [PreserveSig] int GetCount(out int count);
        [PreserveSig] int GetSession(int index, out IAudioSessionControl control);
    }

    [ComImport]
    [Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionControl
    {
        [PreserveSig] int GetState(out DeskThingAudioSessionState state);
        [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid context);
        [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
        [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid context);
        [PreserveSig] int GetGroupingParam(out Guid grouping);
        [PreserveSig] int SetGroupingParam(ref Guid grouping, ref Guid context);
        [PreserveSig] int RegisterAudioSessionNotification(IntPtr client);
        [PreserveSig] int UnregisterAudioSessionNotification(IntPtr client);
    }

    [ComImport]
    [Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioSessionControl2
    {
        [PreserveSig] int GetState(out DeskThingAudioSessionState state);
        [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid context);
        [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
        [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid context);
        [PreserveSig] int GetGroupingParam(out Guid grouping);
        [PreserveSig] int SetGroupingParam(ref Guid grouping, ref Guid context);
        [PreserveSig] int RegisterAudioSessionNotification(IntPtr client);
        [PreserveSig] int UnregisterAudioSessionNotification(IntPtr client);
        [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetProcessId(out uint processId);
        [PreserveSig] int IsSystemSoundsSession();
        [PreserveSig] int SetDuckingPreference([MarshalAs(UnmanagedType.Bool)] bool optOut);
    }

    [ComImport]
    [Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioMeterInformation
    {
        [PreserveSig] int GetPeakValue(out float peak);
        [PreserveSig] int GetMeteringChannelCount(out int count);
        [PreserveSig] int GetChannelsPeakValues(int count, [Out] float[] peaks);
        [PreserveSig] int QueryHardwareSupport(out int mask);
    }

    private static void Release(object value)
    {
        if (value == null || !Marshal.IsComObject(value)) return;
        try { Marshal.ReleaseComObject(value); }
        catch (COMException) { }
        catch (InvalidComObjectException) { }
    }

    [ComImport, Guid("641DD20B-4D41-49CC-ABA3-174B9477BB08"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IDeskThingSessionNotification
    {
        [PreserveSig] int OnSessionCreated(IAudioSessionControl session);
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PropertyKey { public Guid Format; public uint Id; }

    [ComImport, Guid("7991EEC9-7E89-4D85-8390-6C703CEC60C0"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IDeskThingDeviceNotifications
    {
        [PreserveSig] int OnDeviceStateChanged([MarshalAs(UnmanagedType.LPWStr)] string id, uint state);
        [PreserveSig] int OnDeviceAdded([MarshalAs(UnmanagedType.LPWStr)] string id);
        [PreserveSig] int OnDeviceRemoved([MarshalAs(UnmanagedType.LPWStr)] string id);
        [PreserveSig] int OnDefaultDeviceChanged(int flow, int role, [MarshalAs(UnmanagedType.LPWStr)] string id);
        [PreserveSig] int OnPropertyValueChanged([MarshalAs(UnmanagedType.LPWStr)] string id, PropertyKey key);
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public sealed class DeviceNotifications : IDeskThingDeviceNotifications
    {
        private static int Changed() { System.Threading.Interlocked.Increment(ref deviceRevision); return 0; }
        public int OnDeviceStateChanged(string id, uint state) { return Changed(); }
        public int OnDeviceAdded(string id) { return Changed(); }
        public int OnDeviceRemoved(string id) { return Changed(); }
        public int OnDefaultDeviceChanged(int flow, int role, string id) { return Changed(); }
        public int OnPropertyValueChanged(string id, PropertyKey key) { return Changed(); }
    }

    // Session creation callbacks only enqueue references. COM reads/releases and
    // registration changes stay on the MTA worker, never inside an OS callback.
    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public sealed class SessionBucket : IDeskThingSessionNotification, IDisposable
    {
        private readonly IAudioSessionManager2 manager;
        private readonly bool notifications;
        private readonly System.Collections.Concurrent.ConcurrentQueue<IAudioSessionControl> incoming =
            new System.Collections.Concurrent.ConcurrentQueue<IAudioSessionControl>();
        private readonly Dictionary<string, IAudioSessionControl> controls =
            new Dictionary<string, IAudioSessionControl>(StringComparer.Ordinal);
        private long reconciledAt;
        private bool initialized;
        private int disposed;

        public SessionBucket(IAudioSessionManager2 manager)
        {
            this.manager = manager;
            notifications = manager.RegisterSessionNotification(this) == 0;
        }

        public int OnSessionCreated(IAudioSessionControl session)
        {
            if (session != null) incoming.Enqueue(session);
            // A callback already in flight can finish after Unregister returns.
            // Keep its final COM release on the worker, outside the callback.
            if (System.Threading.Volatile.Read(ref disposed) != 0)
                Work.Add(ReleasePending);
            return 0;
        }

        private void ReleasePending()
        {
            IAudioSessionControl pending;
            while (incoming.TryDequeue(out pending)) Release(pending);
        }

        private string Add(IAudioSessionControl control)
        {
            if (control == null) return null;
            // Remoting WMP can create an inactive session owned by this bridge.
            // Holding its control keeps that session alive after the OLE probe
            // is disposed. The bridge itself is never a selectable player.
            // NO_SINGLE_PROCESS still supplies the creating process identifier.
            // https://learn.microsoft.com/windows/win32/api/audiopolicy/nf-audiopolicy-iaudiosessioncontrol2-getprocessid
            uint processId;
            var processResult = ((IAudioSessionControl2)control).GetProcessId(out processId);
            if ((processResult == 0 || processResult == NoSingleProcess) && processId == OwnProcessId)
            {
                Release(control);
                return null;
            }
            string id;
            if (((IAudioSessionControl2)control).GetSessionInstanceIdentifier(out id) != 0 || String.IsNullOrEmpty(id))
            {
                Release(control);
                return null;
            }
            if (controls.ContainsKey(id)) Release(control);
            else controls[id] = control;
            return id;
        }

        private void Drain()
        {
            IAudioSessionControl control;
            while (incoming.TryDequeue(out control)) Add(control);
        }

        public void Read(HashSet<uint> wanted, List<DeskThingAudioSessionSample> result, long now)
        {
            if (System.Threading.Volatile.Read(ref disposed) != 0)
                throw new ObjectDisposedException("SessionBucket");
            // Notifications deliver new sessions immediately. Reconcile once a
            // second as a watchdog for drivers that silently lose callbacks;
            // failed registration retains the original full-scan behavior.
            var reconcile = !initialized || !notifications || now - reconciledAt >= 1000;
            if (reconcile)
            {
                IAudioSessionEnumerator sessions = null;
                try
                {
                    Marshal.ThrowExceptionForHR(manager.GetSessionEnumerator(out sessions));
                    if (sessions == null) throw new COMException("No audio session enumerator");
                    int count;
                    Marshal.ThrowExceptionForHR(sessions.GetCount(out count));
                    for (var index = 0; index < count; index++)
                    {
                        IAudioSessionControl control;
                        if (sessions.GetSession(index, out control) != 0) continue;
                        Add(control);
                    }
                    // SessionCreated can race enumeration and can contain a
                    // session the enumerator has never seen. Drain afterwards.
                    // Absence from this enumerator is not proof of removal:
                    // Windows explicitly allows notification-only sessions.
                    // Expired sessions are released by the fresh state read.
                    initialized = true;
                    reconciledAt = now;
                }
                finally { Release(sessions); }
            }
            Drain();
            foreach (var id in new List<string>(controls.Keys))
            {
                var control = controls[id];
                var control2 = (IAudioSessionControl2)control;
                uint processId;
                var processResult = control2.GetProcessId(out processId);
                var relevant = processResult == 0 && (wanted.Count == 0 || wanted.Contains(processId));
                // Process ownership is checked on every request, including
                // stream switches. Only irrelevant sessions defer their expiry
                // cleanup to the existing watchdog; player state stays fresh.
                if (!relevant && !reconcile) continue;
                DeskThingAudioSessionState state;
                Marshal.ThrowExceptionForHR(control2.GetState(out state));
                if (state == DeskThingAudioSessionState.Expired)
                {
                    Release(control);
                    controls.Remove(id);
                    continue;
                }
                if (!relevant) continue;
                float peak = 0;
                var meter = control as IAudioMeterInformation;
                if (meter != null) meter.GetPeakValue(out peak);
                result.Add(new DeskThingAudioSessionSample { ProcessId = processId, State = state, Peak = peak });
            }
        }

        public void Dispose()
        {
            if (System.Threading.Interlocked.Exchange(ref disposed, 1) != 0) return;
            try { if (notifications) manager.UnregisterSessionNotification(this); }
            catch (COMException) { }
            catch (InvalidComObjectException) { }
            ReleasePending();
            foreach (var control in controls.Values) Release(control);
            controls.Clear();
            Release(manager);
        }
    }

    public static void Reset()
    {
        OnWorker(delegate() { ResetCore(); return true; });
    }

    private static void ResetCore()
    {
        foreach (var manager in SessionManagers.Values) manager.Dispose();
        SessionManagers.Clear();
        try
        {
            if (sharedDeviceEnumerator != null && endpointNotifications)
                sharedDeviceEnumerator.UnregisterEndpointNotificationCallback(DeviceEvents);
        }
        catch (COMException) { }
        catch (InvalidComObjectException) { }
        Release(sharedDeviceEnumerator);
        sharedDeviceEnumerator = null;
        preferredDeviceId = null;
        endpointNotifications = false;
        observedDefaultDeviceId = null;
    }

    private static void CollectDevice(
        IMMDevice device,
        HashSet<uint> wanted,
        List<DeskThingAudioSessionSample> result)
    {
        SessionBucket bucket = null;
        string deviceId = null;
        try
        {
            if (device.GetId(out deviceId) != 0 || String.IsNullOrEmpty(deviceId)) return;
            uint deviceState;
            if (device.GetState(out deviceState) != 0 || (deviceState & DeviceStateActive) == 0)
            {
                if (SessionManagers.TryGetValue(deviceId, out bucket))
                {
                    SessionManagers.Remove(deviceId);
                    bucket.Dispose();
                }
                return;
            }
            if (!SessionManagers.TryGetValue(deviceId, out bucket))
            {
                var managerId = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
                object managerObject;
                if (device.Activate(ref managerId, ClsctxAll, IntPtr.Zero, out managerObject) != 0) return;
                try { bucket = new SessionBucket((IAudioSessionManager2)managerObject); }
                catch { Release(managerObject); throw; }
                SessionManagers[deviceId] = bucket;
            }
            bucket.Read(wanted, result, Clock.ElapsedMilliseconds);
        }
        catch (COMException)
        {
            if (deviceId != null && SessionManagers.Remove(deviceId)) bucket.Dispose();
        }
    }

    public static DeskThingAudioSessionSample[] GetSessions(uint[] processIds)
    {
        return OnWorker(delegate() { return ReadSessions(processIds); });
    }

    private static DeskThingAudioSessionSample[] ReadSessions(uint[] processIds)
    {
        var wanted = new HashSet<uint>(processIds ?? new uint[0]);
        var result = new List<DeskThingAudioSessionSample>();
        IMMDeviceEnumerator deviceEnumerator = null;
        IMMDeviceCollection devices = null;
        IMMDevice defaultDevice = null;

        try
        {
            if (sharedDeviceEnumerator == null)
            {
                sharedDeviceEnumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
                endpointNotifications = sharedDeviceEnumerator.RegisterEndpointNotificationCallback(DeviceEvents) == 0;
            }
            deviceEnumerator = sharedDeviceEnumerator;
            var revision = System.Threading.Volatile.Read(ref deviceRevision);
            if (revision != observedDeviceRevision)
            {
                foreach (var bucket in SessionManagers.Values) bucket.Dispose();
                SessionManagers.Clear();
                preferredDeviceId = null;
                observedDeviceRevision = revision;
            }
            if (!endpointNotifications) preferredDeviceId = null;

            // This cheap lookup stays fresh even if a driver silently loses a
            // default-device notification. It does not enumerate any sessions.
            string currentDefaultId = null;
            if (deviceEnumerator.GetDefaultAudioEndpoint(0, 1, out defaultDevice) == 0 && defaultDevice != null)
                defaultDevice.GetId(out currentDefaultId);
            if (!String.Equals(currentDefaultId, observedDefaultDeviceId, StringComparison.Ordinal))
            {
                SessionBucket previousDefault;
                if (observedDefaultDeviceId != null && SessionManagers.TryGetValue(observedDefaultDeviceId, out previousDefault))
                {
                    SessionManagers.Remove(observedDefaultDeviceId);
                    previousDefault.Dispose();
                }
                preferredDeviceId = null;
                observedDefaultDeviceId = currentDefaultId;
            }

            if (!String.IsNullOrEmpty(preferredDeviceId))
            {
                IMMDevice preferredDevice = null;
                try
                {
                    if (deviceEnumerator.GetDevice(preferredDeviceId, out preferredDevice) == 0 && preferredDevice != null)
                        CollectDevice(preferredDevice, wanted, result);
                }
                finally { Release(preferredDevice); }
                if (result.Count > 0) return result.ToArray();
                preferredDeviceId = null;
            }

            if (defaultDevice != null) CollectDevice(defaultDevice, wanted, result);
            if (result.Count > 0) return result.ToArray();

            if (deviceEnumerator.EnumAudioEndpoints(0, DeviceStateActive, out devices) != 0 || devices == null)
            {
                ResetCore();
                return result.ToArray();
            }

            uint deviceCount;
            if (devices.GetCount(out deviceCount) != 0) return result.ToArray();

            for (uint deviceIndex = 0; deviceIndex < deviceCount; deviceIndex++)
            {
                IMMDevice device = null;
                try
                {
                    if (devices.Item(deviceIndex, out device) != 0 || device == null) continue;
                    CollectDevice(device, wanted, result);
                    if (result.Count > 0)
                    {
                        string id;
                        if (device.GetId(out id) == 0) preferredDeviceId = id;
                        return result.ToArray();
                    }
                }
                finally { Release(device); }
            }
        }
        catch (COMException) { Reset(); }
        finally
        {
            Release(devices);
            Release(defaultDevice);
        }
        return result.ToArray();
    }
}
'@

$wmpRemote = $null
$wmpRemoteLastAttemptAt = 0L
$legacyProcesses = @()
$legacyProcessesUpdatedAt = 0L

function Get-LegacyPlayerProcesses {
  param([switch] $Refresh)

  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if ($Refresh -or ($now - $script:legacyProcessesUpdatedAt) -ge 1000) {
    foreach ($previousProcess in $script:legacyProcesses) { $previousProcess.Dispose() }
    $script:legacyProcesses = @(
      Get-Process -Name 'Media Center*','Media Jukebox*','MediaMonkey','Songs-DB','wmplayer','Microsoft.Media.Player' -ErrorAction SilentlyContinue |
        Sort-Object StartTime
    )
    $script:legacyProcessesUpdatedAt = $now
  }
  # The inventory follows the existing running_players discovery cadence.
  # Playback/position are never cached, and a closed process is removed now.
  foreach ($legacyProcess in $script:legacyProcesses) {
    try {
      if (-not $legacyProcess.HasExited) { $legacyProcess }
    } catch { }
  }
}

function Close-WmpRemote {
  if ($script:wmpRemote) {
    try { $script:wmpRemote.Dispose() } catch { }
  }
  $script:wmpRemote = $null
}

function Get-WmpRemote {
  $process = Get-LegacyPlayerProcesses |
    Where-Object { $_.ProcessName -eq 'wmplayer' } |
    Select-Object -First 1
  if (-not $process) {
    Close-WmpRemote
    return $null
  }

  if ($script:wmpRemote) {
    try {
      if ([bool]$script:wmpRemote.Player.isRemote) { return $script:wmpRemote }
    } catch { }
    Close-WmpRemote
  }

  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if (($now - $script:wmpRemoteLastAttemptAt) -lt 1000) { return $null }
  $script:wmpRemoteLastAttemptAt = $now

  try {
    $candidate = [DeskThingWmpRemote]::new()
    Start-Sleep -Milliseconds 40
    if (-not [bool]$candidate.Player.isRemote) {
      $candidate.Dispose()
      return $null
    }
    $script:wmpRemote = $candidate
    return $script:wmpRemote
  } catch {
    Close-WmpRemote
    return $null
  }
}

function Get-WmpStatus {
  $remote = Get-WmpRemote
  if (-not $remote) { return $null }

  try {
    $player = $remote.Player
    $media = $player.currentMedia
    if (-not $media) { return $null }

    $title = [string]$media.name
    if (-not $title) { $title = [string]$media.getItemInfo('Title') }
    if (-not $title) { return $null }

    $process = Get-LegacyPlayerProcesses |
      Where-Object { $_.ProcessName -eq 'wmplayer' } |
      Select-Object -First 1
    $audioActive = $false
    if ($process) {
      $audioActive = @([DeskThingCoreAudio]::GetSessions(@([uint32]$process.Id))) |
        Where-Object { $_.State -eq [DeskThingAudioSessionState]::Active -or $_.Peak -gt 0.0001 } |
        Select-Object -First 1
    }

    $durationMs = [math]::Max(0, [double]$media.duration * 1000)
    $positionMs = [math]::Max(0, [double]$player.controls.currentPosition * 1000)
    $isPlaying = [int]$player.playState -eq 3
    [pscustomobject]@{
      id = if ([string]$media.sourceURL) { [string]$media.sourceURL } else { $title }
      title = $title
      artist = [string]$media.getItemInfo('Author')
      album = [string]$media.getItemInfo('Album')
      durationMs = [long]$durationMs
      positionMs = [long][math]::Min($positionMs, $durationMs)
      startedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [long]$positionMs
      isPlaying = $isPlaying
      hasAudioSession = [bool]($isPlaying -or $audioActive)
    }
  } catch {
    Close-WmpRemote
    return $null
  }
}

function Send-WmpCommand {
  param(
    [Parameter(Mandatory)] [string] $Command,
    [long] $PositionMs = 0
  )

  $remote = Get-WmpRemote
  if (-not $remote) { return $false }
  try {
    $controls = $remote.Player.controls
    switch ($Command) {
      'play' { $controls.play() }
      'pause' { $controls.pause() }
      'next' { $controls.next() }
      'previous' { $controls.previous() }
      'stop' { $controls.stop() }
      'seek' { $controls.currentPosition = [double]([math]::Max(0, $PositionMs)) / 1000 }
      default { return $false }
    }
    return $true
  } catch {
    Close-WmpRemote
    return $false
  }
}

$jriverAutomation = $null
$jriverAutomationLastAttemptAt = 0L

function Get-JRiverProcess {
  Get-LegacyPlayerProcesses |
    Where-Object {
      $_.ProcessName -match '^Media (?:Center|Jukebox)(?:\s+\d+)?$'
    } |
    Select-Object -First 1
}

function Release-ComReference {
  param($Value)
  if ($Value -and [Runtime.InteropServices.Marshal]::IsComObject($Value)) {
    try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($Value) } catch { }
  }
}

$mediaMonkeyAutomation = $null
$mediaMonkeyAutomationLastAttemptAt = 0L

function Reset-MediaMonkeyAutomation {
  Release-ComReference $script:mediaMonkeyAutomation
  $script:mediaMonkeyAutomation = $null
}

function Get-MediaMonkeyAutomation {
  $process = Get-LegacyPlayerProcesses |
    Where-Object { $_.ProcessName -eq 'MediaMonkey' } |
    Select-Object -First 1
  if (-not $process) {
    Reset-MediaMonkeyAutomation
    return $null
  }

  if ($script:mediaMonkeyAutomation) { return $script:mediaMonkeyAutomation }

  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if (($now - $script:mediaMonkeyAutomationLastAttemptAt) -lt 1000) { return $null }
  $script:mediaMonkeyAutomationLastAttemptAt = $now

  try {
    $candidate = New-Object -ComObject 'SongsDB5.SDBApplication'
    $candidate.ShutdownAfterDisconnect = $false
    $script:mediaMonkeyAutomation = $candidate
    return $script:mediaMonkeyAutomation
  } catch {
    Reset-MediaMonkeyAutomation
    return $null
  }
}

function Get-MediaMonkeyStatus {
  $application = Get-MediaMonkeyAutomation
  if (-not $application) { return $null }

  $player = $null
  $song = $null
  try {
    $player = $application.Player
    $song = $player.CurrentSong
    if (-not $song) { return $null }

    $title = [string]$song.Title
    if (-not $title) { return $null }

    $durationMs = [long][math]::Max(0, [double]$player.CurrentSongLength)
    if ($durationMs -le 0) {
      $durationMs = [long][math]::Max(0, [double]$song.SongLength)
    }
    $positionMs = [long][math]::Max(0, [double]$player.PlaybackTime)
    if ($durationMs -gt 0) { $positionMs = [long][math]::Min($positionMs, $durationMs) }
    $isPaused = [bool]$player.IsPaused
    $isPlaying = [bool]$player.IsPlaying -and -not $isPaused
    $path = [string]$song.Path

    [pscustomobject]@{
      id = if ($path) { $path } elseif ([long]$song.ID -gt 0) { "library:$([long]$song.ID)" } else { $title }
      title = $title
      artist = [string]$song.ArtistName
      album = [string]$song.AlbumName
      durationMs = $durationMs
      positionMs = $positionMs
      startedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $positionMs
      isPlaying = $isPlaying
      hasAudioSession = [bool]($isPlaying -or $isPaused)
    }
  } catch {
    Reset-MediaMonkeyAutomation
    return $null
  } finally {
    Release-ComReference $song
    Release-ComReference $player
  }
}

function Send-MediaMonkeyCommand {
  param(
    [Parameter(Mandatory)] [string] $Command,
    [long] $PositionMs = 0
  )

  $application = Get-MediaMonkeyAutomation
  if (-not $application) { return $false }

  $player = $null
  try {
    $player = $application.Player
    switch ($Command) {
      'play' {
        if (-not [bool]$player.IsPlaying -or [bool]$player.IsPaused) {
          $player.Play()
        }
      }
      'pause' {
        # MediaMonkey's Pause() toggles between paused and playing. Treat the
        # DeskThing Pause command as an idempotent state request.
        if ([bool]$player.IsPlaying -and -not [bool]$player.IsPaused) {
          $player.Pause()
        }
      }
      'next' { $player.Next() }
      'previous' { $player.Previous() }
      'stop' { $player.Stop() }
      'seek' { $player.PlaybackTime = [long][math]::Max(0, $PositionMs) }
      default { return $false }
    }
    return $true
  } catch {
    Reset-MediaMonkeyAutomation
    return $false
  } finally {
    Release-ComReference $player
  }
}

function Reset-JRiverAutomation {
  Release-ComReference $script:jriverAutomation
  $script:jriverAutomation = $null
}

function Get-JRiverAutomationStatus {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if (-not $script:jriverAutomation) {
    if ($now - $script:jriverAutomationLastAttemptAt -lt 2000) { return $null }
    $script:jriverAutomationLastAttemptAt = $now
    try {
      $script:jriverAutomation = [Runtime.InteropServices.Marshal]::GetActiveObject('MediaJukebox Application')
    } catch {
      return $null
    }
  }

  $zones = $null
  $zone = $null
  $playingFile = $null
  $playback = $null
  try {
    $zones = [DeskThingDispatchProperty]::CallNamed($script:jriverAutomation, 'GetZones', @())
    $activeZone = [int][DeskThingDispatchProperty]::CallNamed($zones, 'GetActiveZone', @())
    $zone = [DeskThingDispatchProperty]::CallNamed($zones, 'GetZone', @($activeZone))
    $playingFile = [DeskThingDispatchProperty]::CallNamed($zone, 'GetPlayingFile', @())
    $playback = [DeskThingDispatchProperty]::CallNamed($zone, 'GetPlayback', @())
    if (-not $playingFile -or -not $playback) { return $null }

    $fileId = [long][DeskThingDispatchProperty]::CallNamed($playingFile, 'GetKey', @())
    $positionSeconds = [double][DeskThingDispatchProperty]::Get($playback, 3)
    $durationSeconds = [double][DeskThingDispatchProperty]::Get($playback, 4)
    $state = [int][DeskThingDispatchProperty]::Get($playback, 1)
    $title = [string][DeskThingDispatchProperty]::CallNamed($playingFile, 'Get', @('Name', $false))
    $artist = [string][DeskThingDispatchProperty]::CallNamed($playingFile, 'Get', @('Artist', $false))
    if (-not $artist) { $artist = [string][DeskThingDispatchProperty]::CallNamed($playingFile, 'Get', @('Album Artist', $false)) }
    $album = [string][DeskThingDispatchProperty]::CallNamed($playingFile, 'Get', @('Album', $false))
    return [pscustomobject]@{
      FileId = $fileId
      Title = $title
      Artist = $artist
      Album = $album
      PositionMs = [long][math]::Max(0, [math]::Round($positionSeconds * 1000))
      DurationMs = [long][math]::Max(0, [math]::Round($durationSeconds * 1000))
      State = $state
      IsPlaying = ($state -eq 2)
      ActiveZone = $activeZone
    }
  } catch {
    Reset-JRiverAutomation
    return $null
  } finally {
    Release-ComReference $playback
    Release-ComReference $playingFile
    Release-ComReference $zone
    Release-ComReference $zones
  }
}

function Invoke-JRiverAutomationCommand {
  param(
    [Parameter(Mandatory)] [string] $Command,
    [long] $PositionMs = 0
  )

  if (-not $script:jriverAutomation) { [void](Get-JRiverAutomationStatus) }
  if (-not $script:jriverAutomation) { return $false }

  $zones = $null
  $zone = $null
  $playback = $null
  try {
    $zones = $script:jriverAutomation.GetZones()
    $zone = $zones.GetZone([int]$zones.GetActiveZone())
    $playback = $zone.GetPlayback()
    if (-not $playback) { return $false }
    switch ($Command) {
      'play' {
        $state = [int][DeskThingDispatchProperty]::Get($playback, 1)
        # JRiver's Play() restarts the current file. Pause() is a toggle, so
        # resuming an already paused player must use Pause() again.
        if ($state -eq 1) {
          $playback.Pause()
        } elseif ($state -ne 2) {
          $playback.Play()
        }
        break
      }
      'pause' {
        $state = [int][DeskThingDispatchProperty]::Get($playback, 1)
        if ($state -eq 2) { $playback.Pause() }
        break
      }
      'stop' { $playback.Stop(); break }
      # IMJPlaybackAutomation.Position is the playback position in seconds.
      # Its properties do not bind as PowerShell properties: set it by name.
      'seek' {
        $seconds = [int][math]::Round([math]::Max(0, $PositionMs) / 1000)
        [void]$playback.GetType().InvokeMember(
          'Position', [Reflection.BindingFlags]::SetProperty, $null, $playback, @($seconds))
        break
      }
      'next' { $playback.Next(); break }
      'previous' { $playback.Previous(); break }
      default { return $false }
    }
    return $true
  } catch {
    Reset-JRiverAutomation
    return $false
  } finally {
    Release-ComReference $playback
    Release-ComReference $zone
    Release-ComReference $zones
  }
}

function Get-MediaFileInfo {
  param([Parameter(Mandatory)] [string] $Path)

  try {
    $shell = New-Object -ComObject Shell.Application
    $folder = $shell.Namespace([IO.Path]::GetDirectoryName($Path))
    $item = $folder.ParseName([IO.Path]::GetFileName($Path))
    if (-not $item) { return $null }

    $durationValue = $item.ExtendedProperty('System.Media.Duration')
    $durationMs = if ($durationValue) {
      [long][math]::Round(([double]$durationValue) / 10000.0)
    } else {
      $durationText = $folder.GetDetailsOf($item, 27)
      $duration = [TimeSpan]::Zero
      if ([TimeSpan]::TryParse($durationText, [ref]$duration)) {
        [long][math]::Round($duration.TotalMilliseconds)
      } else {
        0L
      }
    }

    return [pscustomobject]@{
      Path = $Path
      Title = [string]$item.ExtendedProperty('System.Title')
      Artist = [string](@($item.ExtendedProperty('System.Music.Artist')) -join '; ')
      Album = [string]$item.ExtendedProperty('System.Music.AlbumTitle')
      DurationMs = $durationMs
    }
  } catch { }
  return $null
}

function Get-JRiverAudioState {
  param([Parameter(Mandatory)] $Process)

  $processIds = @($Process | ForEach-Object { [uint32]$_.Id })
  $samples = @([DeskThingCoreAudio]::GetSessions($processIds))
  return [pscustomobject]@{
    Exists = $samples.Count -gt 0
    IsPlaying = @($samples | Where-Object { $_.State -eq [DeskThingAudioSessionState]::Active }).Count -gt 0
    Peak = if ($samples.Count -gt 0) {
      [double](($samples | Measure-Object -Property Peak -Maximum).Maximum)
    } else {
      0.0
    }
  }
}

function Get-ActiveAudioPlayer {
  $ignoredProcesses = @(
    'audiodg',
    'DeskThing',
    'powershell',
    'pwsh',
    'SystemSettings',
    'explorer'
  )
  $samples = @([DeskThingCoreAudio]::GetSessions(@())) |
    Where-Object {
      $_.ProcessId -gt 0 -and
      $_.State -eq [DeskThingAudioSessionState]::Active
    } |
    Sort-Object Peak -Descending
  $seen = @{}

  foreach ($sample in $samples) {
    if ($seen.ContainsKey($sample.ProcessId)) { continue }
    $seen[$sample.ProcessId] = $true
    $process = Get-Process -Id $sample.ProcessId -ErrorAction SilentlyContinue
    if (-not $process -or $process.ProcessName -in $ignoredProcesses) { continue }

    # Some players render and play audio in sibling processes. Prefer the
    # audible process itself, then a visible sibling with the same executable.
    $windowProcess = if ($process.MainWindowHandle -ne 0 -and $process.MainWindowTitle) {
      $process
    } else {
      Get-Process -Name $process.ProcessName -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |
        Sort-Object StartTime -Descending |
        Select-Object -First 1
    }
    # Headless/minimized players can own an active audio session without a
    # visible top-level window. Keep the audible process itself so arbitration
    # can still identify the real source.
    if (-not $windowProcess) { $windowProcess = $process }

    $windowTitle = if ($windowProcess.MainWindowTitle) {
      [string]$windowProcess.MainWindowTitle
    } else {
      [string]$windowProcess.ProcessName
    }

    return [pscustomobject]@{
      process = $windowProcess.ProcessName
      title = $windowTitle
      windowHandle = $windowProcess.MainWindowHandle.ToInt64()
      peak = [double]$sample.Peak
    }
  }
  return $null
}

function Get-JRiverStatus {
  $process = Get-JRiverProcess
  if (-not $process) { return $null }
  $automation = Get-JRiverAutomationStatus
  if (-not $automation) { return $null }

  $title = [string]$automation.Title
  $artist = [string]$automation.Artist
  $album = [string]$automation.Album
  # Imported files can carry a date in the Album field.
  if ($album -match '^\s*\d{1,4}[./-]\d{1,2}[./-]\d{1,4}\s*$') { $album = '' }
  # Some libraries store "Artist / Track" in Name and leave Artist empty.
  if (-not $artist -and $title -match '^\s*(.+?)\s+/\s+(.+?)\s*$') {
    $artist = $Matches[1].Trim()
    $title = $Matches[2].Trim()
  }

  $durationMs = [long]$automation.DurationMs
  $positionMs = [long]$automation.PositionMs
  if ($durationMs -gt 0) { $positionMs = [math]::Min($positionMs, $durationMs) }
  $audio = Get-JRiverAudioState -Process @($process)

  return [pscustomobject]@{
    id = [string]$automation.FileId
    title = $title
    artist = $artist
    album = $album
    durationMs = $durationMs
    positionMs = [long]$positionMs
    startedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [long]$positionMs
    isPlaying = [bool]$automation.IsPlaying
    hasAudioSession = [bool]$audio.Exists
  }
}

$asTaskMethod = [System.WindowsRuntimeSystemExtensions].GetMethods() |
  Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.IsGenericMethodDefinition -and
    $_.GetParameters().Count -eq 1
  } |
  Select-Object -First 1

function Wait-WinRtResult {
  param(
    [Parameter(Mandatory)] $Operation,
    [Parameter(Mandatory)] [Type] $ResultType
  )

  $task = $asTaskMethod.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
  $task.Wait()
  return $task.Result
}

function Write-BridgeResponse {
  param([Parameter(Mandatory)] $Value)
  [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress -Depth 5))
  [Console]::Out.Flush()
  $script:bridgeResponseCount += 1

  # Some legacy COM/WinRT combinations retain memory inside PowerShell. The
  # Node wrapper reconnects automatically, so recycle only after responding
  # and only when the worker has actually grown beyond a safe ceiling.
  if (($script:bridgeResponseCount % 250) -eq 0) {
    $workingSet = (Get-Process -Id $PID -ErrorAction SilentlyContinue).WorkingSet64
    if ($workingSet -gt 419430400) { [Environment]::Exit(0) }
  }
}

$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]
$manager = $null
$bridgeResponseCount = 0

while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }

  try {
    $request = $line | ConvertFrom-Json

    if ($request.command -eq 'running_players') {
      $players = @()
      $processNames = @(
        Get-LegacyPlayerProcesses -Refresh |
          Select-Object -ExpandProperty ProcessName
      )
      if ($processNames | Where-Object { $_ -match '^(Media Center|Media Jukebox)' }) {
        $players += 'jriver'
      }
      if ($processNames | Where-Object { $_ -match '^(MediaMonkey|Songs-DB)' }) {
        $players += 'mediamonkey'
      }
      if ($processNames | Where-Object { $_ -match '^(wmplayer|Microsoft\.Media\.Player)' }) {
        $players += 'wmp'
      }
      Write-BridgeResponse ([pscustomobject]@{
        requestId = $request.requestId
        ok = $true
        players = @($players)
      })
      continue
    }

    if ($request.command -eq 'mediamonkey_status') {
      $status = Get-MediaMonkeyStatus
      if (-not $status -or -not $status.title) {
        Write-BridgeResponse ([pscustomobject]@{
          requestId = $request.requestId
          ok = $false
          error = 'mediamonkey_media_not_found'
        })
        continue
      }

      $status | Add-Member -NotePropertyName requestId -NotePropertyValue $request.requestId
      $status | Add-Member -NotePropertyName ok -NotePropertyValue $true
      Write-BridgeResponse $status
      continue
    }

    if ($request.command -like 'mediamonkey_*') {
      $mediaMonkeyCommand = [string]$request.command -replace '^mediamonkey_', ''
      Write-BridgeResponse ([pscustomobject]@{
        requestId = $request.requestId
        ok = [bool](Send-MediaMonkeyCommand -Command $mediaMonkeyCommand -PositionMs ([long]$request.positionMs))
      })
      continue
    }

    if ($request.command -eq 'wmp_status') {
      $status = Get-WmpStatus
      if (-not $status -or -not $status.title) {
        Write-BridgeResponse ([pscustomobject]@{
          requestId = $request.requestId
          ok = $false
          error = 'wmp_media_not_found'
        })
        continue
      }

      $status | Add-Member -NotePropertyName requestId -NotePropertyValue $request.requestId
      $status | Add-Member -NotePropertyName ok -NotePropertyValue $true
      Write-BridgeResponse $status
      continue
    }

    if ($request.command -like 'wmp_*') {
      $wmpCommand = [string]$request.command -replace '^wmp_', ''
      Write-BridgeResponse ([pscustomobject]@{
        requestId = $request.requestId
        ok = [bool](Send-WmpCommand -Command $wmpCommand -PositionMs ([long]$request.positionMs))
      })
      continue
    }

    if ($request.command -eq 'media_file_info') {
      # Tags of one local file that a player reports as playing (MPC gives
      # only the path). Never a folder, a share or a URL.
      $path = [string]$request.path
      $info = if ($path -match '^[A-Za-z]:\\[^\\]' -and [IO.File]::Exists($path)) { Get-MediaFileInfo -Path $path } else { $null }
      Write-BridgeResponse ([pscustomobject]@{
        requestId = $request.requestId
        ok = [bool]$info
        title = if ($info) { $info.Title } else { '' }
        artist = if ($info) { $info.Artist } else { '' }
        album = if ($info) { $info.Album } else { '' }
      })
      continue
    }

    if ($request.command -eq 'jriver_status') {
      $status = Get-JRiverStatus
      if (-not $status -or -not $status.title) {
        Write-BridgeResponse ([pscustomobject]@{
          requestId = $request.requestId
          ok = $false
          error = 'jriver_media_not_found'
        })
        continue
      }

      $status | Add-Member -NotePropertyName requestId -NotePropertyValue $request.requestId
      $status | Add-Member -NotePropertyName ok -NotePropertyValue $true
      Write-BridgeResponse $status
      continue
    }

    if ($request.command -eq 'active_audio_player') {
      $activePlayer = Get-ActiveAudioPlayer
      if (-not $activePlayer) {
        Write-BridgeResponse ([pscustomobject]@{
          requestId = $request.requestId
          ok = $false
          error = 'active_audio_player_not_found'
        })
        continue
      }

      $activePlayer | Add-Member -NotePropertyName requestId -NotePropertyValue $request.requestId
      $activePlayer | Add-Member -NotePropertyName ok -NotePropertyValue $true
      Write-BridgeResponse $activePlayer
      continue
    }

    if ($request.command -like 'jriver_*') {
      $jriverCommand = [string]$request.command -replace '^jriver_', ''
      Write-BridgeResponse ([pscustomobject]@{
        requestId = $request.requestId
        ok = [bool](Invoke-JRiverAutomationCommand -Command $jriverCommand -PositionMs ([long]$request.positionMs))
      })
      continue
    }

    if (-not $manager) {
      $manager = Wait-WinRtResult -Operation ($managerType::RequestAsync()) -ResultType $managerType
    }

    if ($request.command -eq 'current') {
      $current = $manager.GetCurrentSession()
      if (-not $current) {
        Write-BridgeResponse ([pscustomobject]@{
          requestId = $request.requestId
          ok = $false
          error = 'no_current_session'
        })
        continue
      }

      $currentPlayback = $current.GetPlaybackInfo()
      Write-BridgeResponse ([pscustomobject]@{
        requestId = $request.requestId
        ok = $true
        id = $current.SourceAppUserModelId
        isPlaying = $currentPlayback.PlaybackStatus.ToString() -eq 'Playing'
      })
      continue
    }

    $session = $manager.GetSessions() |
      Where-Object { $_.SourceAppUserModelId -eq $request.id } |
      Select-Object -First 1

    if (-not $session) {
      Write-BridgeResponse ([pscustomobject]@{
        requestId = $request.requestId
        ok = $false
        error = 'session_not_found'
      })
      continue
    }

    if ($request.command -eq 'timeline') {
      $timeline = $session.GetTimelineProperties()
      $playback = $session.GetPlaybackInfo()
      $startTicks = $timeline.StartTime.Ticks
      $endTicks = $timeline.EndTime.Ticks
      $positionTicks = $timeline.Position.Ticks
      $isPlaying = $playback.PlaybackStatus.ToString() -eq 'Playing'
      # Browsers publish Position only on play, pause and seek. Report how much
      # media time has passed since then; an unset date (1601) counts as none.
      $elapsedMs = 0
      if ($isPlaying -and $timeline.LastUpdatedTime.Year -gt 2000) {
        $rate = if ($playback.PlaybackRate -gt 0) { [double]$playback.PlaybackRate } else { 1 }
        $sinceUpdate = [DateTimeOffset]::UtcNow - $timeline.LastUpdatedTime
        $elapsedMs = [math]::Max(0, $sinceUpdate.TotalMilliseconds * $rate)
      }
      Write-BridgeResponse ([pscustomobject]@{
        requestId = $request.requestId
        ok = $true
        durationMs = [math]::Max(0, ($endTicks - $startTicks) / 10000)
        positionMs = [math]::Max(0, ($positionTicks - $startTicks) / 10000)
        elapsedMs = [long]$elapsedMs
        isPlaying = $isPlaying
      })
      continue
    }

    $operation = switch ($request.command) {
      'play' { $session.TryPlayAsync() }
      'pause' { $session.TryPauseAsync() }
      'next' { $session.TrySkipNextAsync() }
      'previous' { $session.TrySkipPreviousAsync() }
      'seek' {
        $positionTicks = [long]([math]::Round([double]$request.positionMs * 10000))
        $session.TryChangePlaybackPositionAsync($positionTicks)
      }
      default { throw "unsupported_command:$($request.command)" }
    }

    $succeeded = Wait-WinRtResult -Operation $operation -ResultType ([bool])
    Write-BridgeResponse ([pscustomobject]@{
      requestId = $request.requestId
      ok = [bool]$succeeded
    })
  } catch {
    Write-BridgeResponse ([pscustomobject]@{
      requestId = if ($request) { $request.requestId } else { $null }
      ok = $false
      error = $_.Exception.Message
    })
  }
}

Close-WmpRemote
Reset-MediaMonkeyAutomation
Reset-JRiverAutomation
[DeskThingCoreAudio]::Reset()
foreach ($legacyProcess in $legacyProcesses) { $legacyProcess.Dispose() }
