using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Threading;

// Optional elevated Windows Service helper for ZEZHAconnect.
// Enables Ctrl+Alt+Del (SendSAS) over a local named pipe (\\.\pipe\ZEZHAconnectSAS)
// when installed via install-service.bat as Administrator.
internal sealed class ZezhService : ServiceBase {
    private const string PipeName = "ZEZHAconnectSAS";
    private Thread _worker;
    private volatile bool _running;

    [DllImport("sas.dll", SetLastError = true)]
    private static extern void SendSAS(bool AsUser);

    public ZezhService() {
        ServiceName = "ZEZHAconnectHelper";
        CanStop = true;
    }

    protected override void OnStart(string[] args) {
        _running = true;
        _worker = new Thread(PipeLoop) { IsBackground = true };
        _worker.Start();
    }

    protected override void OnStop() {
        _running = false;
        try {
            using (var c = new NamedPipeClientStream(".", PipeName, PipeDirection.InOut)) {
                c.Connect(200);
            }
        } catch {}
    }

    private static PipeSecurity BuildPipeSecurity() {
        var ps = new PipeSecurity();
        ps.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
            PipeAccessRights.FullControl, AccessControlType.Allow));
        ps.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
            PipeAccessRights.FullControl, AccessControlType.Allow));
        ps.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.InteractiveSid, null),
            PipeAccessRights.ReadWrite, AccessControlType.Allow));
        return ps;
    }

    private void PipeLoop() {
        while (_running) {
            NamedPipeServerStream server = null;
            try {
                server = new NamedPipeServerStream(
                    PipeName,
                    PipeDirection.InOut,
                    1,
                    PipeTransmissionMode.Byte,
                    PipeOptions.None,
                    1024,
                    1024,
                    BuildPipeSecurity());
                server.WaitForConnection();
                if (!_running) break;

                using (var reader = new StreamReader(server))
                using (var writer = new StreamWriter(server) { AutoFlush = true }) {
                    string cmd = reader.ReadLine();
                    if (cmd == "PING") {
                        writer.WriteLine("OK PONG");
                    } else if (cmd == "SAS") {
                        try {
                            SendSAS(false);
                            writer.WriteLine("OK SAS_SENT");
                        } catch (Exception ex) {
                            writer.WriteLine("ERR " + ex.Message);
                        }
                    } else {
                        writer.WriteLine("ERR UNKNOWN");
                    }
                }
            } catch {
                Thread.Sleep(250);
            } finally {
                if (server != null) {
                    try { server.Dispose(); } catch {}
                }
            }
        }
    }

    private static void Main() {
        Run(new ZezhService());
    }
}
