// Experimental local duplex watcher for dsh-cua-suite (C# 5 compatible for Windows PowerShell 5.1 Add-Type).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace DshDuplex
{
    public class EventInfo
    {
        public int Seq;
        public string Type;
        public long Ts;
        public long MonoMs;
        public double Diff;
        public string Frame;
        public int Width;
        public int Height;
        public int Frames;
    }

    public class Server
    {
        [StructLayout(LayoutKind.Sequential)]
        struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)]
        struct GUITHREADINFO
        {
            public int cbSize;
            public uint flags;
            public IntPtr hwndActive;
            public IntPtr hwndFocus;
            public IntPtr hwndCapture;
            public IntPtr hwndMenuOwner;
            public IntPtr hwndMoveSize;
            public IntPtr hwndCaret;
            public RECT rcCaret;
        }

        [DllImport("user32.dll")]
        static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("dwmapi.dll")]
        static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")]
        static extern uint MapVirtualKey(uint uCode, uint uMapType);
        [DllImport("user32.dll")]
        static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);
        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        readonly int _port;
        readonly string _token;
        readonly IntPtr _hwnd;
        readonly int _fps;
        readonly int _frameIntervalMs;
        readonly int _stableMs;
        readonly double _threshold;
        readonly int _rx, _ry, _rw, _rh;
        readonly bool _hasRegion;
        readonly string _framesDir;

        HttpListener _listener;
        Thread _captureThread;
        readonly object _gate = new object();
        readonly Stopwatch _sw = Stopwatch.StartNew();
        readonly List<EventInfo> _events = new List<EventInfo>();
        volatile bool _running = true;

        int _seq = 0;
        long _frames = 0;
        long _lastChangeMs = 0;
        bool _stable = false;
        double _lastDiff = 0;
        string _error = null;
        EventInfo _lastEvent = null;
        EventInfo _lastStable = null;
        string _lastAction = null;
        string _plan = null;
        bool _planRunning = false;
        int _capX, _capY, _capW, _capH;
        DateTime _uvEpoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        public Server(int port, string token, long hwnd, int fps, int stableMs, double threshold, string region, string framesDir)
        {
            _port = port;
            _token = token ?? "";
            _hwnd = new IntPtr(hwnd);
            _fps = Math.Max(1, Math.Min(60, fps));
            _frameIntervalMs = Math.Max(1, 1000 / _fps);
            _stableMs = Math.Max(20, stableMs);
            _threshold = threshold > 0 ? threshold : 0.8;
            _framesDir = framesDir;
            if (!string.IsNullOrEmpty(region))
            {
                string[] p = region.Split(',');
                if (p.Length == 4)
                {
                    int.TryParse(p[0], out _rx);
                    int.TryParse(p[1], out _ry);
                    int.TryParse(p[2], out _rw);
                    int.TryParse(p[3], out _rh);
                    _hasRegion = _rw > 0 && _rh > 0;
                }
            }
        }

        public static int MainEntry(string[] args) { return 0; }

        public void Run()
        {
            try { SetProcessDPIAware(); } catch { }
            Directory.CreateDirectory(_framesDir);
            _listener = new HttpListener();
            _listener.Prefixes.Add("http://127.0.0.1:" + _port + "/");
            _listener.Start();
            _captureThread = new Thread(CaptureLoop);
            _captureThread.IsBackground = true;
            _captureThread.Start();
            Console.WriteLine("READY " + _port);
            Console.Out.Flush();
            try
            {
                while (_running)
                {
                    HttpListenerContext ctx;
                    try { ctx = _listener.GetContext(); }
                    catch { if (!_running) break; continue; }
                    ThreadPool.QueueUserWorkItem(delegate(object o) { Handle((HttpListenerContext)o); }, ctx);
                }
            }
            finally
            {
                _running = false;
                try { _listener.Stop(); } catch { }
                try { _listener.Close(); } catch { }
                try { _captureThread.Join(1500); } catch { }
            }
        }

        RECT GetTargetRect()
        {
            RECT r;
            int hr = 0;
            try { hr = DwmGetWindowAttribute(_hwnd, 9, out r, Marshal.SizeOf(typeof(RECT))); }
            catch { hr = -1; r = new RECT(); }
            if (hr != 0 || r.Right <= r.Left || r.Bottom <= r.Top)
            {
                if (!GetWindowRect(_hwnd, out r)) throw new Exception("GetWindowRect failed for hwnd " + _hwnd.ToInt64());
            }
            return r;
        }

        byte[] ComputeSignature(Bitmap bmp, int width, int height, int step, out int sigW, out int sigH)
        {
            sigW = (width + step - 1) / step;
            sigH = (height + step - 1) / step;
            Rectangle rect = new Rectangle(0, 0, width, height);
            BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                int stride = Math.Abs(data.Stride);
                byte[] row = new byte[stride];
                byte[] sig = new byte[sigW * sigH];
                for (int y = 0, sy = 0; y < height; y += step, sy++)
                {
                    Marshal.Copy(IntPtr.Add(data.Scan0, y * stride), row, 0, stride);
                    for (int x = 0, sx = 0; x < width; x += step, sx++)
                    {
                        int i = x * 3;
                        int b = row[i], g = row[i + 1], r = row[i + 2];
                        sig[sy * sigW + sx] = (byte)((r * 77 + g * 150 + b * 29) >> 8);
                    }
                }
                return sig;
            }
            finally { bmp.UnlockBits(data); }
        }

        void RecordEventLocked(string type, long nowMono, double diff, string frame, int width, int height, long frames)
        {
            _seq++;
            EventInfo e = new EventInfo();
            e.Seq = _seq;
            e.Type = type;
            e.Ts = (long)(DateTime.UtcNow - _uvEpoch).TotalMilliseconds;
            e.MonoMs = nowMono;
            e.Diff = diff;
            e.Frame = frame;
            e.Width = width;
            e.Height = height;
            e.Frames = (int)Math.Min(int.MaxValue, frames);
            _events.Add(e);
            if (_events.Count > 200) _events.RemoveAt(0);
            _lastEvent = e;
            if (type == "stable") _lastStable = e;
            Monitor.PulseAll(_gate);
        }

        void CaptureLoop()
        {
            Bitmap bmp = null;
            Graphics g = null;
            byte[] prevSig = null;
            int prevW = 0, prevH = 0;
            int lastBmpW = 0, lastBmpH = 0;
            IntPtr prevFocus = new IntPtr(-1);
            try
            {
                while (_running)
                {
                    long t0 = _sw.ElapsedMilliseconds;
                    try
                    {
                        RECT r = GetTargetRect();
                        int x = r.Left, y = r.Top, w = r.Right - r.Left, h = r.Bottom - r.Top;
                        if (_hasRegion)
                        {
                            x += _rx; y += _ry; w = _rw; h = _rh;
                        }
                        if (w <= 0 || h <= 0) throw new Exception("empty capture region");
                        if (bmp == null || w != lastBmpW || h != lastBmpH)
                        {
                            if (g != null) g.Dispose();
                            if (bmp != null) bmp.Dispose();
                            bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb);
                            g = Graphics.FromImage(bmp);
                            lastBmpW = w; lastBmpH = h;
                            prevSig = null;
                        }
                        g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);

                        int sigW, sigH;
                        byte[] sig = ComputeSignature(bmp, w, h, 4, out sigW, out sigH);
                        double diff = 0;
                        bool moved = false;
                        if (prevSig != null && prevSig.Length == sig.Length && sigW == prevW && sigH == prevH)
                        {
                            long sum = 0;
                            for (int i = 0; i < sig.Length; i++)
                            {
                                int d = sig[i] - prevSig[i];
                                if (d < 0) d = -d;
                                sum += d;
                            }
                            diff = (double)sum / sig.Length;
                            moved = diff > _threshold;
                        }
                        prevSig = sig; prevW = sigW; prevH = sigH;
                        // 语义补充：键盘焦点控件变化（如 Tab 产生的细边框）往往低于像素阈值，但属于真实界面变化。
                        bool focusChanged = false;
                        try
                        {
                            uint focusPid;
                            uint focusThread = GetWindowThreadProcessId(_hwnd, out focusPid);
                            GUITHREADINFO gi = new GUITHREADINFO();
                            gi.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
                            if (focusThread != 0 && GetGUIThreadInfo(focusThread, ref gi))
                            {
                                if (prevFocus != new IntPtr(-1) && gi.hwndFocus != prevFocus) focusChanged = true;
                                prevFocus = gi.hwndFocus;
                            }
                        }
                        catch { }
                        if (focusChanged) moved = true;

                        long now = _sw.ElapsedMilliseconds;
                        lock (_gate)
                        {
                            _frames++;
                            _capX = x; _capY = y; _capW = w; _capH = h;
                            _error = null;
                            if (moved)
                            {
                                _lastDiff = diff;
                                _lastChangeMs = now;
                                if (_stable)
                                {
                                    _stable = false;
                                    RecordEventLocked("motion", now, diff, null, w, h, _frames);
                                }
                            }
                            else if (!_stable && _frames > 1 && now - _lastChangeMs >= _stableMs)
                            {
                                _stable = true;
                                int nextSeq = _seq + 1;
                                string path = Path.Combine(_framesDir, "stable_" + nextSeq + ".jpg");
                                try
                                {
                                    ImageCodecInfo jpeg = null;
                                    foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
                                        if (c.FormatID == ImageFormat.Jpeg.Guid) { jpeg = c; break; }
                                    EncoderParameters ep = new EncoderParameters(1);
                                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 70L);
                                    bmp.Save(path, jpeg, ep);
                                }
                                catch { path = null; }
                                RecordEventLocked("stable", now, diff, path, w, h, _frames);
                                try
                                {
                                    int oldSeq = _seq - 40;
                                    if (oldSeq > 0)
                                    {
                                        string old = Path.Combine(_framesDir, "stable_" + oldSeq + ".jpg");
                                        if (File.Exists(old)) File.Delete(old);
                                    }
                                }
                                catch { }
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        lock (_gate) { _error = ex.GetType().Name + ": " + ex.Message; }
                    }
                    int rest = _frameIntervalMs - (int)(_sw.ElapsedMilliseconds - t0);
                    if (rest < 1) rest = 1;
                    Thread.Sleep(rest);
                }
            }
            finally
            {
                if (g != null) g.Dispose();
                if (bmp != null) bmp.Dispose();
            }
        }

        static string Esc(string s)
        {
            if (s == null) return "";
            StringBuilder b = new StringBuilder();
            foreach (char c in s)
            {
                if (c == '\\') b.Append("\\\\");
                else if (c == '"') b.Append("\\\"");
                else if (c == '\r') b.Append("\\r");
                else if (c == '\n') b.Append("\\n");
                else if (c == '\t') b.Append("\\t");
                else if (c < 32) b.Append(" ");
                else b.Append(c);
            }
            return b.ToString();
        }

        string EventJson(EventInfo e, long now)
        {
            if (e == null) return "null";
            return "{" +
                "\"seq\":" + e.Seq + "," +
                "\"type\":\"" + Esc(e.Type) + "\"," +
                "\"ts\":" + e.Ts + "," +
                "\"monoMs\":" + e.MonoMs + "," +
                "\"ageMs\":" + Math.Max(0, now - e.MonoMs) + "," +
                "\"diff\":" + e.Diff.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture) + "," +
                "\"frame\":" + (e.Frame == null ? "null" : "\"" + Esc(e.Frame) + "\"") + "," +
                "\"width\":" + e.Width + ",\"height\":" + e.Height + ",\"frames\":" + e.Frames +
                "}";
        }

        string StatusJson()
        {
            lock (_gate)
            {
                long now = _sw.ElapsedMilliseconds;
                double actual = _frames > 0 ? (_frames * 1000.0 / Math.Max(1, now)) : 0;
                return "{" +
                    "\"ok\":true,\"running\":true,\"pid\":" + Process.GetCurrentProcess().Id + "," +
                    "\"hwnd\":" + _hwnd.ToInt64() + "," +
                    "\"fpsTarget\":" + _fps + ",\"rtFps\":" + actual.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + "," +
                    "\"frames\":" + _frames + ",\"seq\":" + _seq + ",\"stable\":" + (_stable ? "true" : "false") + "," +
                    "\"lastDiff\":" + _lastDiff.ToString("0.####", System.Globalization.CultureInfo.InvariantCulture) + "," +
                    "\"motionAgeMs\":" + (_lastChangeMs > 0 ? (now - _lastChangeMs) : -1) + "," +
                    "\"capture\":{\"x\":" + _capX + ",\"y\":" + _capY + ",\"width\":" + _capW + ",\"height\":" + _capH + "}," +
                    "\"region\":" + (_hasRegion ? "{\"x\":" + _rx + ",\"y\":" + _ry + ",\"width\":" + _rw + ",\"height\":" + _rh + "}" : "null") + "," +
                    "\"threshold\":" + _threshold.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture) + "," +
                    "\"stableMs\":" + _stableMs + ",\"framesDir\":\"" + Esc(_framesDir) + "\"," +
                    "\"error\":" + (_error == null ? "null" : "\"" + Esc(_error) + "\"") + "," +
                    "\"lastAction\":" + (_lastAction == null ? "null" : _lastAction) + "," +
                    "\"plan\":" + (_plan == null ? "null" : _plan) + "," +
                    "\"lastEvent\":" + EventJson(_lastEvent, now) + "," +
                    "\"lastStable\":" + EventJson(_lastStable, now) +
                    "}";
            }
        }

        Dictionary<string, string> ParseQuery(Uri u)
        {
            Dictionary<string, string> d = new Dictionary<string, string>();
            if (string.IsNullOrEmpty(u.Query)) return d;
            string q = u.Query.Length > 0 && u.Query[0] == '?' ? u.Query.Substring(1) : u.Query;
            foreach (string part in q.Split('&'))
            {
                if (part.Length == 0) continue;
                int idx = part.IndexOf('=');
                string k = idx < 0 ? part : part.Substring(0, idx);
                string v = idx < 0 ? "" : part.Substring(idx + 1);
                try { k = Uri.UnescapeDataString(k.Replace('+', ' ')); v = Uri.UnescapeDataString(v.Replace('+', ' ')); } catch { }
                d[k] = v;
            }
            return d;
        }

        int GetInt(Dictionary<string, string> q, string key, int def)
        {
            string s;
            int v;
            if (q.TryGetValue(key, out s) && int.TryParse(s, out v)) return v;
            return def;
        }

        void Send(HttpListenerContext ctx, int code, string json)
        {
            try
            {
                byte[] buf = Encoding.UTF8.GetBytes(json);
                ctx.Response.StatusCode = code;
                ctx.Response.ContentType = "application/json; charset=utf-8";
                ctx.Response.ContentLength64 = buf.Length;
                ctx.Response.OutputStream.Write(buf, 0, buf.Length);
                ctx.Response.OutputStream.Close();
            }
            catch { }
        }

        ushort VkFor(string key)
        {
            if (string.IsNullOrEmpty(key)) return 0;
            string k = key.Trim().ToLowerInvariant();
            if (k == "left" || k == "arrowleft") return 0x25;
            if (k == "up" || k == "arrowup") return 0x26;
            if (k == "right" || k == "arrowright") return 0x27;
            if (k == "down" || k == "arrowdown") return 0x28;
            if (k == "enter" || k == "return") return 0x0D;
            if (k == "esc" || k == "escape") return 0x1B;
            if (k == "tab") return 0x09;
            if (k == "space") return 0x20;
            if (k == "backspace") return 0x08;
            if (k.Length == 1)
            {
                char c = char.ToUpperInvariant(k[0]);
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
            }
            return 0;
        }

        bool SendKey(string key, int pressMs)
        {
            ushort vk = VkFor(key);
            if (vk == 0) return false;
            bool ext = vk >= 0x21 && vk <= 0x28;
            uint scan = MapVirtualKey(vk, 0);
            uint down = 1u | (scan << 16);
            if (ext) down |= (1u << 24);
            uint up = down | (1u << 30) | (1u << 31);
            PostMessage(_hwnd, 0x0100, new IntPtr(vk), new IntPtr((int)down));
            Thread.Sleep(Math.Max(1, Math.Min(500, pressMs)));
            PostMessage(_hwnd, 0x0101, new IntPtr(vk), new IntPtr((int)up));
            return true;
        }

        void ActionAsync(string key, int pressMs, int delayMs)
        {
            try
            {
                if (delayMs > 0) Thread.Sleep(delayMs);
                long ts = (long)(DateTime.UtcNow - _uvEpoch).TotalMilliseconds;
                bool sent = SendKey(key, pressMs);
                lock (_gate)
                {
                    _lastAction = "{\"key\":\"" + Esc(key) + "\",\"sent\":" + (sent ? "true" : "false") + ",\"scheduledDelayMs\":" + delayMs + ",\"ts\":" + ts + "}";
                }
            }
            catch { }
        }

        EventInfo WaitEventAfter(int afterSeq, string type, int timeoutMs)
        {
            long deadline = _sw.ElapsedMilliseconds + timeoutMs;
            lock (_gate)
            {
                while (true)
                {
                    for (int i = 0; i < _events.Count; i++)
                    {
                        EventInfo e = _events[i];
                        if (e.Seq > afterSeq && (type == "any" || e.Type == type)) return e;
                    }
                    long rem = deadline - _sw.ElapsedMilliseconds;
                    if (rem <= 0) return null;
                    Monitor.Wait(_gate, (int)Math.Min(rem, 150));
                }
            }
        }

        void RunPlan(string[] keys, int timeoutPerStepMs)
        {
            StringBuilder ops = new StringBuilder();
            string error = null;
            int completed = 0;
            for (int i = 0; i < keys.Length; i++)
            {
                int seqBefore = 0;
                lock (_gate) { seqBefore = _seq; }
                bool sent = SendKey(keys[i], 30);
                long sendTs = (long)(DateTime.UtcNow - _uvEpoch).TotalMilliseconds;
                if (!sent) { error = "unsupported-key:" + keys[i]; break; }
                EventInfo motion = WaitEventAfter(seqBefore, "motion", timeoutPerStepMs);
                if (motion == null) { error = "no-motion-after:" + keys[i]; break; }
                EventInfo stable = WaitEventAfter(motion.Seq, "stable", timeoutPerStepMs);
                if (stable == null) { error = "no-stable-after:" + keys[i]; break; }
                long latency = stable.Ts - sendTs;
                if (ops.Length > 0) ops.Append(",");
                ops.Append("{\"index\":" + i + ",\"key\":\"" + Esc(keys[i]) + "\",\"sendTs\":" + sendTs +
                    ",\"motionSeq\":" + motion.Seq + ",\"stableSeq\":" + stable.Seq + ",\"latencyMs\":" + latency +
                    ",\"frame\":" + (stable.Frame == null ? "null" : "\"" + Esc(stable.Frame) + "\"") + "}");
                completed++;
                lock (_gate)
                {
                    _plan = "{\"running\":true,\"keys\":" + keys.Length + ",\"completed\":" + completed + ",\"error\":null,\"ops\":[" + ops.ToString() + "]}";
                }
            }
            lock (_gate)
            {
                _plan = "{\"running\":false,\"keys\":" + keys.Length + ",\"completed\":" + completed + ",\"error\":" + (error == null ? "null" : "\"" + Esc(error) + "\"") + ",\"ops\":[" + ops.ToString() + "]}";
                _planRunning = false;
            }
        }

        void Handle(HttpListenerContext ctx)
        {
            try
            {
                string path = ctx.Request.Url.AbsolutePath;
                Dictionary<string, string> q = ParseQuery(ctx.Request.Url);
                string tok;
                if (!string.IsNullOrEmpty(_token) && (!q.TryGetValue("token", out tok) || tok != _token))
                {
                    Send(ctx, 403, "{\"ok\":false,\"error\":\"forbidden\"}");
                    return;
                }
                if (path == "/status" || path == "/latest")
                {
                    Send(ctx, 200, StatusJson());
                    return;
                }
                if (path == "/events")
                {
                    int after = GetInt(q, "afterSeq", 0);
                    int limit = Math.Max(1, Math.Min(100, GetInt(q, "limit", 20)));
                    string type; if (!q.TryGetValue("type", out type) || string.IsNullOrEmpty(type)) type = "any";
                    lock (_gate)
                    {
                        long now = _sw.ElapsedMilliseconds;
                        List<string> outList = new List<string>();
                        foreach (EventInfo e in _events)
                        {
                            if (e.Seq <= after) continue;
                            if (type != "any" && e.Type != type) continue;
                            outList.Add(EventJson(e, now));
                            if (outList.Count >= limit) break;
                        }
                        string json = "{\"ok\":true,\"seq\":" + _seq + ",\"stable\":" + (_stable ? "true" : "false") + ",\"events\":[" + string.Join(",", outList.ToArray()) + "]}";
                        Send(ctx, 200, json);
                    }
                    return;
                }
                if (path == "/watch")
                {
                    string type; if (!q.TryGetValue("type", out type) || string.IsNullOrEmpty(type)) type = "any";
                    int timeout = Math.Max(20, Math.Min(15000, GetInt(q, "timeoutMs", 3000)));
                    int after;
                    string sAfter;
                    if (!q.TryGetValue("afterSeq", out sAfter) || !int.TryParse(sAfter, out after))
                    {
                        lock (_gate) { after = _seq; }
                    }
                    long started = _sw.ElapsedMilliseconds;
                    long deadline = started + timeout;
                    lock (_gate)
                    {
                        while (true)
                        {
                            for (int i = 0; i < _events.Count; i++)
                            {
                                EventInfo e = _events[i];
                                if (e.Seq <= after) continue;
                                if (type != "any" && e.Type != type) continue;
                                Send(ctx, 200, "{\"ok\":true,\"timeout\":false,\"event\":" + EventJson(e, _sw.ElapsedMilliseconds) + "}");
                                return;
                            }
                            long now = _sw.ElapsedMilliseconds;
                            long rem = deadline - now;
                            if (rem <= 0) break;
                            Monitor.Wait(_gate, (int)Math.Min(rem, 250));
                        }
                        Send(ctx, 200, "{\"ok\":true,\"timeout\":true,\"seq\":" + _seq + ",\"stable\":" + (_stable ? "true" : "false") + ",\"lastEvent\":" + EventJson(_lastEvent, _sw.ElapsedMilliseconds) + "}");
                    }
                    return;
                }
                if (path == "/stop")
                {
                    Send(ctx, 200, "{\"ok\":true,\"stopping\":true}");
                    _running = false;
                    try { _listener.Stop(); } catch { }
                    return;
                }
                if (path == "/key")
                {
                    string key;
                    if (!q.TryGetValue("key", out key) || VkFor(key) == 0)
                    {
                        Send(ctx, 400, "{\"ok\":false,\"error\":\"unsupported-key\"}");
                        return;
                    }
                    int delayMs = Math.Max(0, Math.Min(10000, GetInt(q, "delayMs", 0)));
                    int pressMs = Math.Max(1, Math.Min(500, GetInt(q, "pressMs", 30)));
                    long ts = (long)(DateTime.UtcNow - _uvEpoch).TotalMilliseconds;
                    if (delayMs > 0)
                    {
                        Thread t = new Thread(delegate() { ActionAsync(key, pressMs, delayMs); });
                        t.IsBackground = true;
                        t.Start();
                        Send(ctx, 200, "{\"ok\":true,\"scheduled\":true,\"key\":\"" + Esc(key) + "\",\"delayMs\":" + delayMs + ",\"ts\":" + ts + "}");
                    }
                    else
                    {
                        bool sent = SendKey(key, pressMs);
                        _lastAction = "{\"key\":\"" + Esc(key) + "\",\"sent\":" + (sent ? "true" : "false") + ",\"scheduledDelayMs\":0,\"ts\":" + ts + "}";
                        Send(ctx, 200, "{\"ok\":true,\"scheduled\":false,\"key\":\"" + Esc(key) + "\",\"sent\":" + (sent ? "true" : "false") + ",\"ts\":" + ts + "}");
                    }
                    return;
                }
                if (path == "/plan")
                {
                    string keysArg;
                    if (!q.TryGetValue("keys", out keysArg) || string.IsNullOrEmpty(keysArg))
                    {
                        Send(ctx, 400, "{\"ok\":false,\"error\":\"keys-required\"}");
                        return;
                    }
                    string[] keys = keysArg.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
                    if (keys.Length == 0 || keys.Length > 20)
                    {
                        Send(ctx, 400, "{\"ok\":false,\"error\":\"keys-count-1-to-20\"}");
                        return;
                    }
                    for (int i = 0; i < keys.Length; i++)
                    {
                        keys[i] = keys[i].Trim();
                        if (VkFor(keys[i]) == 0)
                        {
                            Send(ctx, 400, "{\"ok\":false,\"error\":\"unsupported-key:" + Esc(keys[i]) + "\"}");
                            return;
                        }
                    }
                    int timeoutPerStep = Math.Max(200, Math.Min(8000, GetInt(q, "timeoutPerStepMs", 2500)));
                    lock (_gate)
                    {
                        if (_planRunning)
                        {
                            Send(ctx, 409, "{\"ok\":false,\"error\":\"plan-already-running\"}");
                            return;
                        }
                        _planRunning = true;
                        _plan = "{\"running\":true,\"keys\":" + keys.Length + ",\"completed\":0,\"error\":null,\"ops\":[]}";
                    }
                    string[] keysCopy = keys;
                    Thread t = new Thread(delegate() { RunPlan(keysCopy, timeoutPerStep); });
                    t.IsBackground = true;
                    t.Start();
                    Send(ctx, 200, "{\"ok\":true,\"scheduled\":true,\"keys\":" + keys.Length + "}");
                    return;
                }
                Send(ctx, 404, "{\"ok\":false,\"error\":\"not-found\"}");
            }
            catch (Exception ex)
            {
                try { Send(ctx, 500, "{\"ok\":false,\"error\":\"" + Esc(ex.Message) + "\"}"); } catch { }
            }
        }
    }
}
