using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Text.Json;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.Exceptions;
using FlaUI.UIA3;

namespace Entwurf.Bridge;

/// <summary>Independent UIA adapter for the existing signed-in Windows ChatGPT application. No browser/profile/token access.</summary>
public sealed class WindowsImageSurface : IImageAutomationSurface
{
    readonly object uiGate = new();
    readonly NativeImageWindowAccess windowAccess = new(ReadWindowIdentity);
    UIA3Automation? automation;
    NativeImageTarget? sourceTarget;
    sealed record Frame(List<NativeImageNode> Nodes, Dictionary<string, AutomationElement> Elements, string DocumentId, bool HasAdditionalContent);
    sealed record Binding(int Version, long Window, int ProcessId, long ProcessStartedUtcTicks, string DocumentId,
        string EditId, string[] BeforeIds, string PromptSha256, string? UserId, NativeGeneratedImage? Result, string? PreviewRootId,
        string DraftCleanupState = "not_started", string? UserHeadingId = null);
    sealed class Conversation(NativeImageTarget target, string documentId, string editId, HashSet<string> before, string? prompt, string promptSha256) : PreparedImageConversation
    {
        public NativeImageTarget Target { get; } = target;
        public string DocumentId { get; } = documentId;
        public string EditId { get; } = editId;
        public HashSet<string> Before { get; } = before;
        public string? Prompt { get; } = prompt;
        public string PromptSha256 { get; } = promptSha256;
        public bool Submitted;
        public string? UserId;
        public string? UserHeadingId;
        public NativeGeneratedImage? Result;
        public string? PreviewRootId;
        public bool PromptWriteDispatched, PromptWriteAcknowledged, PromptClearDispatched, PromptClearAcknowledged;
    }

    public Task<ImageSurfaceProbe> ProbeAsync(CancellationToken cancellation) => Task.Run(() => ReadProbe(() =>
    {
        cancellation.ThrowIfCancellationRequested();
        lock (uiGate)
        {
            var targets = DiscoverTargets();
            // A new status probe may forget a closed launch source. Prepared
            // conversations keep their own immutable target through download.
            if (sourceTarget is not null && !targets.Contains(sourceTarget)) sourceTarget = null;
            return ProbeSource(targets, GetForegroundWindow(), target => ProbeTarget(target, cancellation));
        }
    }), cancellation);

    // OpenInputDesktop fails while the Winlogon secured desktop owns the input queue.
    // The desktop name itself is not exported; only readability is returned.
    internal static bool InputDesktopReadable()
    {
        const uint DesktopReadObjects = 0x0001;
        var desktop = OpenInputDesktop(0, false, DesktopReadObjects);
        if (desktop == 0) return false;
        try { return true; }
        finally { CloseDesktop(desktop); }
    }

    internal static ImageSurfaceProbe ReadProbe(Func<ImageSurfaceProbe> read)
    {
        try { return read(); }
        catch (ImageAutomationException error) { return new ImageSurfaceProbe(false, error.Reason); }
        catch (Exception error) when (error is COMException or InvalidOperationException or TimeoutException or FlaUIException)
        { return new ImageSurfaceProbe(false, "image_surface_unavailable"); }
    }

    // WTSSessionInfoEx, level 1, starts with a DWORD and a union aligned
    // to the 64-bit time fields. Only read the session identity and flags.
    // This is diagnostic evidence after a failed launch, never an input
    // permission or a reason to replay a menu action.
    static bool SessionLocked()
    {
        const int SessionInfoEx = 25;
        using var process = Process.GetCurrentProcess();
        if (!Environment.Is64BitProcess || !WTSQuerySessionInformationW(0, process.SessionId, SessionInfoEx, out var buffer, out var length)) return false;
        try
        {
            return buffer != 0 && length >= 20 && Marshal.ReadInt32(buffer) == 1
                && Marshal.ReadInt32(buffer, 8) == process.SessionId && Marshal.ReadInt32(buffer, 16) == 0;
        }
        finally { if (buffer != 0) WTSFreeMemory(buffer); }
    }

    public async Task<PreparedImageConversation> PrepareAsync(ImageAutomationRun run, CancellationToken cancellation)
    {
        try { return await PrepareWindowAsync(run, cancellation); }
        catch (ImageAutomationException error) when ((error.Reason is "independent_window_unavailable" or "image_surface_unavailable") && SessionLocked())
        {
            throw new ImageAutomationException("windows_locked");
        }
    }

    async Task<PreparedImageConversation> PrepareWindowAsync(ImageAutomationRun run, CancellationToken cancellation)
    {
        var preparation = new NativeImagePreparation();
        var frames = new Dictionary<NativeImageTarget, Frame>();
        NativeImageFrame ReadFrame(NativeImageTarget target)
        {
            var frame = Capture(target, cancellation);
            frames[target] = frame;
            return new(frame.Nodes, frame.DocumentId, frame.HasAdditionalContent);
        }
        lock (uiGate)
        {
            cancellation.ThrowIfCancellationRequested();
            var source = Discover(cancellation);
            preparation.Begin(source, DiscoverTargets(), ReadFrame, target =>
            {
                sourceTarget = target;
                OpenNewWindow(target, cancellation);
            }, cancellation, target => ImageHome(frames[target]));
        }
        var deadline = Stopwatch.StartNew();
        while (deadline.Elapsed < TimeSpan.FromSeconds(35))
        {
            cancellation.ThrowIfCancellationRequested();
            lock (uiGate)
            {
                var edit = preparation.Advance(DiscoverTargets(), target =>
                {
                    RequireWindow(target, cancellation);
                    return ReadFrame(target);
                }, (target, node) =>
                {
                    var element = frames[target].Elements[node.Id];
                    return element.Patterns.Value.IsSupported && !element.Patterns.Value.Pattern.IsReadOnly.Value ? ReadValue(element) : null;
                }, (target, id) =>
                {
                    RequireWindow(target, cancellation);
                    var element = frames[target].Elements[id];
                    var node = frames[target].Nodes.Single(x => x.Id == id);
                    if (node.Role == "Button" && element.Patterns.ExpandCollapse.IsSupported
                        && (node.Name is "显示侧边栏" or "Show sidebar" or "更多" or "More" || NativeImagePreparation.IsCodexName(node.Name)))
                    {
                        windowAccess.Perform(target, cancellation, () =>
                        {
                            if (element.Name != node.Name || element.IsOffscreen || !element.IsEnabled)
                                throw new ImageAutomationException("conversation_changed");
                            element.Patterns.ExpandCollapse.Pattern.Expand();
                        });
                    }
                    else Invoke(target, element, cancellation);
                }, cancellation, target => RefreshBlankWindow(target, cancellation));
                if (edit is not null)
                {
                    var target = preparation.Target!;
                    var frame = frames[target];
                    return new Conversation(target, frame.DocumentId, edit.Id, frame.Nodes.Select(x => x.Id).ToHashSet(StringComparer.Ordinal), run.Prompt, run.PromptSha256);
                }
            }
            await Task.Delay(500, cancellation);
        }
        throw new ImageAutomationException(preparation.Target is null ? "independent_window_unavailable" : "image_surface_unavailable");
    }

    public async Task WriteAndVerifyPromptAsync(PreparedImageConversation conversation, string prompt, CancellationToken cancellation)
    {
        var run = Cast(conversation);
        lock (uiGate)
        {
            var frame = BeforeSubmit(run, cancellation);
            var edit = frame.Elements[run.EditId];
            if (ReadValue(edit).Length != 0 || prompt != run.Prompt) throw new ImageAutomationException("user_changed_composer");
            RequireWindow(run.Target, cancellation);
            SetValue(run.Target, edit, prompt, cancellation, () => run.PromptWriteDispatched = true);
        }
        var promptObserved = false;
        var settled = Stopwatch.StartNew();
        while (settled.Elapsed < TimeSpan.FromSeconds(4))
        {
            await Task.Delay(150, cancellation);
            lock (uiGate)
            {
                var frame = BeforeSubmit(run, cancellation);
                var value = ReadValue(frame.Elements[run.EditId]);
                // Chromium dispatches SetValue asynchronously. An empty snapshot can
                // precede renderer acknowledgement; a different draft never can.
                if (value != prompt)
                {
                    if (value.Length != 0 || promptObserved) throw new ImageAutomationException("user_changed_composer");
                    continue;
                }
                promptObserved = true;
                run.PromptWriteAcknowledged = true;
                var parent = NativeImagePage.ComposerRow(frame.Nodes, frame.Nodes.Single(x => x.Id == run.EditId));
                if (frame.Nodes.Count(x => x.ParentId == parent && x.Role == "Button" && x.Visible && x.Enabled
                    && x.Name is "发送" or "Send" or "Send prompt" or "Send message") == 1) return;
            }
        }
        throw new ImageAutomationException("image_surface_unavailable");
    }

    public Task SubmitOnceAsync(PreparedImageConversation conversation, CancellationToken cancellation)
    {
        var run = Cast(conversation);
        lock (uiGate)
        {
            if (run.Submitted) throw new ImageAutomationException("submission_uncertain");
            var frame = BeforeSubmit(run, cancellation);
            if (ReadValue(frame.Elements[run.EditId]) != run.Prompt) throw new ImageAutomationException("user_changed_composer");
            var parent = NativeImagePage.ComposerRow(frame.Nodes, frame.Nodes.Single(x => x.Id == run.EditId));
            var send = frame.Nodes.Where(x => x.ParentId == parent && x.Role == "Button" && x.Visible && x.Enabled && x.Name is "发送" or "Send" or "Send prompt" or "Send message").ToArray();
            if (send.Length != 1) throw new ImageAutomationException("image_surface_unavailable");
            RequireWindow(run.Target, cancellation);
            windowAccess.Perform(run.Target, cancellation, () =>
            {
                run.Submitted = true; // An ambiguous native call can never trigger a second Invoke.
                InvokePattern(frame.Elements[send[0].Id], cancellation);
            });
        }
        return Task.CompletedTask;
    }

    public async Task WaitForGeneratedImageAsync(PreparedImageConversation conversation, CancellationToken cancellation)
    {
        var run = Cast(conversation);
        var elapsed = Stopwatch.StartNew();
        // The Images gallery briefly renders an optimistic user turn, then
        // replaces the h4 when the new conversation is persisted. Observe
        // one stable ID before binding it. Never rebind a confirmed turn.
        string? pendingHeading = null;
        var pendingSince = TimeSpan.Zero;
        string? stableId = null;
        var stableSince = TimeSpan.Zero;
        while (elapsed.Elapsed < TimeSpan.FromMinutes(8))
        {
            cancellation.ThrowIfCancellationRequested();
            lock (uiGate)
            {
                RequireWindow(run.Target, cancellation);
                var remaining = TimeSpan.FromMinutes(8) - elapsed.Elapsed;
                if (remaining <= TimeSpan.Zero) break;
                var frame = CaptureComplete(run.Target, cancellation, run, () => stableId = null,
                    remaining < TimeSpan.FromSeconds(3) ? remaining : TimeSpan.FromSeconds(3));
                if (frame.DocumentId != run.DocumentId || HasLogin(frame.Nodes)) throw new ImageAutomationException("conversation_changed");
                var ownUser = NativeImageEvidence.FindUserTurnByHash(frame.Nodes, run.Before, run.PromptSha256, run.UserId, run.UserHeadingId);
                if (run.UserHeadingId is null && pendingHeading != ownUser?.HeadingId)
                {
                    pendingHeading = ownUser?.HeadingId;
                    pendingSince = elapsed.Elapsed;
                }
                if (ownUser is not null && (run.UserHeadingId is not null || elapsed.Elapsed - pendingSince >= TimeSpan.FromSeconds(3)))
                {
                    run.UserId = ownUser.TextId;
                    run.UserHeadingId = ownUser.HeadingId;
                }
                if (run.UserId is null && elapsed.Elapsed > TimeSpan.FromSeconds(20)) throw new ImageAutomationException("conversation_changed");
                var result = NativeImageEvidence.FindByHash(frame.Nodes, run.Before, run.PromptSha256, run.UserId, run.UserHeadingId);
                if (run.Result is not null && result is not null && !NativeImageEvidence.SameResponse(result, run.Result))
                    throw new ImageAutomationException("conversation_changed");
                var generating = frame.Nodes.Any(x => x.Visible && NativeImageEvidence.IsGenerating(x.Name));
                if (run.UserHeadingId is not null && result is not null && !generating)
                {
                    var image = frame.Nodes.Single(x => x.Id == result.ImageId);
                    var signature = result.ImageId + ":" + result.ActionId + ":" + result.AssistantId + ":" + result.UserHeadingId + ":" + image.Width + "x" + image.Height;
                    if (stableId != signature) { stableId = signature; stableSince = elapsed.Elapsed; }
                    else if (elapsed.Elapsed - stableSince >= TimeSpan.FromSeconds(2)) { run.Result = result; return; }
                }
                else stableId = null;
            }
            await Task.Delay(500, cancellation);
        }
        throw new ImageAutomationException("generation_timeout");
    }
    public async Task<string> DownloadOriginalAsync(PreparedImageConversation conversation, string ownedDirectory, CancellationToken cancellation)
    {
        var run = Cast(conversation);
        NativeGeneratedImage expected = run.Result ?? throw new ImageAutomationException("download_unavailable");
        HashSet<string> beforePreview;
        lock (uiGate)
        {
            RequireWindow(run.Target, cancellation);
            if (SaveDialog(run.Target) is not null) throw new ImageAutomationException("download_dialog_unavailable");
            var frame = Capture(run.Target, cancellation, run);
            var current = NativeImageEvidence.FindByHash(frame.Nodes, run.Before, run.PromptSha256, run.UserId, run.UserHeadingId);
            if (!NativeImageEvidence.SameResponse(current, expected) || frame.Nodes.Any(x => x.Visible && NativeImageEvidence.IsGenerating(x.Name)))
                throw new ImageAutomationException("conversation_changed");
            expected = current!;
            run.UserId = expected.UserId;
            run.Result = expected;
            beforePreview = frame.Nodes.Select(x => x.Id).ToHashSet(StringComparer.Ordinal);
            Invoke(run.Target, frame.Elements[expected.ActionId], cancellation);
        }
        if (expected.OpensPreview)
        {
            var opened = false;
            var wait = Stopwatch.StartNew();
            while (!opened && wait.Elapsed < TimeSpan.FromSeconds(15))
            {
                await Task.Delay(300, cancellation);
                lock (uiGate)
                {
                    RequireWindow(run.Target, cancellation);
                    var remaining = TimeSpan.FromSeconds(15) - wait.Elapsed;
                    if (remaining <= TimeSpan.Zero) break;
                    var frame = CaptureComplete(run.Target, cancellation, run, timeout:
                        remaining < TimeSpan.FromSeconds(3) ? remaining : TimeSpan.FromSeconds(3));
                    var previews = frame.Nodes.Where(x => x.Visible && x.Role is "Window" or "Group"
                        && !beforePreview.Contains(x.Id) && IsPreviewDialog(x.Name)).ToArray();
                    if (previews.Length > 1) throw new ImageAutomationException("download_unavailable");
                    if (previews.Length == 0) continue;
                    run.PreviewRootId = previews[0].Id;
                    var download = NativeImageEvidence.FindPreviewDownload(frame.Nodes, beforePreview, run.PreviewRootId);
                    if (download is not null)
                    {
                        if (SaveDialog(run.Target) is not null) throw new ImageAutomationException("download_dialog_unavailable");
                        Invoke(run.Target, frame.Elements[download.Id], cancellation);
                        opened = true;
                    }
                }
            }
            if (!opened) throw new ImageAutomationException("download_unavailable");
        }
        var destination = Path.Combine(Path.GetFullPath(ownedDirectory), "generated-" + Guid.NewGuid().ToString("N") + ".png");
        ImageAutomationSession.EnsureOrdinaryPath(destination);
        NativeSaveDialog? ReadOwnedDialog()
        {
            lock (uiGate)
            {
                RequireWindow(run.Target, cancellation);
                var dialog = SaveDialog(run.Target);
                if (dialog is null) return null;
                var dialogId = ReadRuntimeId(dialog);
                var controls = ReadSaveControls(dialog);
                return new(dialogId, () => SaveOwnedDialog(dialogId), SaveControlsReady(controls));
            }
        }
        static bool VisibleFileName(AutomationElement edit, AutomationElement dialog)
        {
            if (edit.Properties.IsOffscreen.TryGetValue(out var offscreen)) return !offscreen;
            // The native Win32 filename edit on Windows 11 omits UIA_IsOffscreen.
            // Only accept a visible child HWND in this exact owned Save As dialog.
            var handle = edit.Properties.NativeWindowHandle.ValueOrDefault;
            var owner = dialog.Properties.NativeWindowHandle.ValueOrDefault;
            return handle != 0 && owner != 0 && IsChild(owner, handle) && IsWindowVisible(handle)
                && edit.BoundingRectangle is { Width: > 0, Height: > 0 };
        }
        (AutomationElement? Edit, AutomationElement? Save) ReadSaveControls(AutomationElement dialog)
        {
            var edits = dialog.FindAllDescendants(x => x.ByControlType(ControlType.Edit))
                .Where(x => (x.Properties.AutomationId.ValueOrDefault == "1001"
                    || x.Properties.Name.ValueOrDefault is "文件名(N):" or "文件名:" or "File name:" or "File name")
                    && VisibleFileName(x, dialog)).ToArray();
            var save = dialog.FindAllDescendants(x => x.ByControlType(ControlType.Button))
                .Where(x => x.Properties.AutomationId.ValueOrDefault == "1" && x.Properties.IsOffscreen.TryGetValue(out var offscreen)
                    && !offscreen && x.Properties.Name.ValueOrDefault is "保存(S)" or "保存" or "Save" or "&Save").ToArray();
            if (edits.Length > 1 || save.Length > 1) throw new ImageAutomationException("download_dialog_unavailable");
            return (edits.SingleOrDefault(), save.SingleOrDefault());
        }
        bool SaveControlsReady((AutomationElement? Edit, AutomationElement? Save) controls)
            => controls.Edit is not null && controls.Save is not null
                && controls.Edit.IsEnabled && controls.Edit.Patterns.Value.IsSupported && !controls.Edit.Patterns.Value.Pattern.IsReadOnly.Value
                && controls.Save.IsEnabled && controls.Save.Patterns.Invoke.IsSupported;
        void SaveOwnedDialog(string expectedId)
        {
            lock (uiGate)
            {
                RequireWindow(run.Target, cancellation);
                var dialog = SaveDialog(run.Target);
                if (dialog is null || ReadRuntimeId(dialog) != expectedId)
                    throw new ImageAutomationException("download_dialog_unavailable");
                var controls = ReadSaveControls(dialog);
                if (!SaveControlsReady(controls)) throw new ImageAutomationException("download_dialog_unavailable");
                windowAccess.Perform(run.Target, cancellation, () =>
                {
                    var edit = controls.Edit!;
                    if (!edit.IsEnabled || !VisibleFileName(edit, dialog) || edit.Patterns.Value.Pattern.IsReadOnly.Value)
                        throw new ImageAutomationException("download_dialog_unavailable");
                    edit.Patterns.Value.Pattern.SetValue(destination);
                });
                if (ReadValue(controls.Edit!) != destination) throw new ImageAutomationException("download_dialog_unavailable");
                cancellation.ThrowIfCancellationRequested();
                Invoke(run.Target, controls.Save!, cancellation);
            }
        }
        bool FileReady()
        {
            if (File.Exists(destination))
            {
                try
                {
                    ImageAutomationSession.EnsureOrdinaryPath(destination);
                    using var file = new FileStream(destination, FileMode.Open, FileAccess.Read, FileShare.None);
                    if (file.Length > ImageAutomationSession.MaximumImageBytes) throw new ImageAutomationException("artifact_invalid");
                    if (file.Length > 0) return true;
                }
                catch (IOException) { }
            }
            return false;
        }
        await NativeImageSaveLifecycle.WaitAsync(ReadOwnedDialog, FileReady, cancellation);
        return destination;
    }

    public async Task ClearOwnedDraftAsync(PreparedImageConversation conversation, string prompt, CancellationToken cancellation)
    {
        var run = Cast(conversation);
        lock (uiGate)
        {
            // A precondition or durable-binding failure can leave a prepared window
            // without any owned write. Matching text alone cannot authorize cleanup.
            if (run.Submitted || !run.PromptWriteDispatched) return;
            var frame = BeforeSubmit(run, cancellation);
            var edit = frame.Elements[run.EditId];
            var value = ReadValue(edit);
            if (value.Length == 0 && (!run.PromptWriteDispatched || run.PromptWriteAcknowledged))
            { run.PromptClearAcknowledged = true; return; }
            if (value != prompt) throw new ImageAutomationException(value.Length == 0 ? "image_surface_unavailable" : "user_changed_composer");
            run.PromptWriteAcknowledged = true;
            SetValue(run.Target, edit, "", cancellation, () => run.PromptClearDispatched = true);
        }
        var settled = Stopwatch.StartNew();
        while (settled.Elapsed < TimeSpan.FromSeconds(4))
        {
            await Task.Delay(100, cancellation);
            lock (uiGate)
            {
                var frame = BeforeSubmit(run, cancellation);
                var value = ReadValue(frame.Elements[run.EditId]);
                if (value.Length == 0) { run.PromptClearAcknowledged = true; return; }
                if (value != prompt) throw new ImageAutomationException("user_changed_composer");
            }
        }
        throw new ImageAutomationException("image_surface_unavailable");
    }

    public JsonElement? ExportBinding(PreparedImageConversation conversation)
    {
        var run = Cast(conversation);
        return ImageAutomationJson.Element(new Binding(2, run.Target.Handle.ToInt64(), run.Target.ProcessId, run.Target.Started.Ticks,
            run.DocumentId, run.EditId, run.Before.ToArray(), run.PromptSha256, run.UserId, run.Result, run.PreviewRootId,
            run.Submitted ? "submitted" : run.PromptClearAcknowledged ? "cleared" : run.PromptClearDispatched ? "clear_unconfirmed"
                : run.PromptWriteAcknowledged ? "draft_present_or_changed" : run.PromptWriteDispatched ? "write_unconfirmed" : "not_started", run.UserHeadingId));
    }

    public async Task<PreparedImageConversation?> RestoreSubmittedAsync(ImageRunRecord record, JsonElement saved, CancellationToken cancellation)
    {
        var binding = saved.Deserialize<Binding>(ImageAutomationJson.Options) ?? throw new ImageAutomationException("submission_uncertain");
        if (record.SubmitIntent is not true || binding.Version is not (1 or 2) || binding.PromptSha256 != record.PromptSha256 || binding.BeforeIds.Length > 4096
            || (binding.Version == 2 && binding.UserId is not null && binding.UserHeadingId is null)
            || binding.Window == 0 || binding.ProcessId <= 0) throw new ImageAutomationException("submission_uncertain");
        var target = new NativeImageTarget((nint)binding.Window, binding.ProcessId, new DateTime(binding.ProcessStartedUtcTicks, DateTimeKind.Utc));
        var run = new Conversation(target, binding.DocumentId, binding.EditId, binding.BeforeIds.ToHashSet(StringComparer.Ordinal), null, binding.PromptSha256)
            { Submitted = true, UserId = binding.UserId, UserHeadingId = binding.Version == 2 ? binding.UserHeadingId : null,
                Result = binding.Result, PreviewRootId = binding.PreviewRootId };
        // A preview opened by this run can hide the source transcript from UIA. Close only that exact bound preview,
        // then revalidate the original user turn before considering a new download action.
        var dismissal = run.PreviewRootId is { } ownedPreview
            ? new NativeImagePreviewDismissal(run.DocumentId, ownedPreview, run.Before, run.PromptSha256, run.UserId, run.UserHeadingId)
            : null;
        string? dispatchedCloseId = null;
        lock (uiGate)
        {
            RequireWindow(target, cancellation);
            using var process = Process.GetProcessById(target.ProcessId);
            if (PackageVersion(process) is null) throw new ImageAutomationException("conversation_changed");
            var frame = Capture(target, cancellation, run);
            if (frame.DocumentId != run.DocumentId) throw new ImageAutomationException("conversation_changed");
            if (dismissal is not null)
            {
                if (SaveDialog(target) is not null) throw new ImageAutomationException("download_dialog_unavailable");
                if (dismissal.ReadPreview(new(frame.Nodes, frame.DocumentId)) is { } preview)
                {
                    RequireWindow(target, cancellation);
                    var close = NativeImageEvidence.FindPreviewClose(frame.Nodes, preview.Id);
                    dispatchedCloseId = close.Id;
                    Invoke(target, frame.Elements[close.Id], cancellation);
                }
            }
        }
        if (dismissal is not null)
        {
            var own = await dismissal.WaitAsync(remaining =>
            {
                lock (uiGate)
                {
                    var frame = CaptureComplete(target, cancellation, run, timeout: remaining);
                    if (SaveDialog(target) is not null) throw new ImageAutomationException("download_dialog_unavailable");
                    RequireWindow(target, cancellation);
                    return new(frame.Nodes, frame.DocumentId);
                }
            }, dispatchedCloseId, cancellation);
            lock (uiGate)
            {
                RequireWindow(target, cancellation);
                run.UserId = own.TextId;
                run.UserHeadingId = own.HeadingId;
                run.PreviewRootId = null;
                return run;
            }
        }
        await Task.Delay(300, cancellation);
        lock (uiGate)
        {
            var frame = Capture(target, cancellation, run);
            if (frame.DocumentId != run.DocumentId) throw new ImageAutomationException("submission_uncertain");
            var own = NativeImageEvidence.FindUserTurnByHash(frame.Nodes, run.Before, run.PromptSha256, run.UserId, run.UserHeadingId);
            if (own is null) throw new ImageAutomationException("submission_uncertain");
            run.UserId = own.TextId;
            run.UserHeadingId = own.HeadingId;
            return run;
        }
    }

    Frame BeforeSubmit(Conversation run, CancellationToken cancellation)
    {
        RequireWindow(run.Target, cancellation);
        var frame = Capture(run.Target, cancellation);
        if (frame.DocumentId != run.DocumentId || !ImageHome(frame) || !frame.Elements.ContainsKey(run.EditId))
            throw new ImageAutomationException("conversation_changed");
        return frame;
    }
    static Conversation Cast(PreparedImageConversation conversation) => conversation as Conversation ?? throw new ImageAutomationException("invalid_run");
    string ReadValue(AutomationElement edit)
    {
        if (!edit.Patterns.Value.IsSupported || edit.Patterns.Value.Pattern.IsReadOnly.Value) throw new ImageAutomationException("image_surface_unavailable");
        var value = edit.Patterns.Value.Pattern.Value.Value;
        if (!NativeComposerValue.HasClass(edit.Properties.ClassName.ValueOrDefault ?? "", "ProseMirror")) return value;
        var placeholder = edit.Name;
        if (placeholder.Length is 0 or > 256 || (value != placeholder + "\n" && value != "\n")) return value;
        automation ??= new UIA3Automation { ConnectionTimeout = TimeSpan.FromSeconds(2), TransactionTimeout = TimeSpan.FromSeconds(2) };
        var walker = automation.TreeWalkerFactory.GetRawViewWalker();
        var queue = new Queue<(AutomationElement Element, string? Parent)>();
        queue.Enqueue((edit, null));
        var nodes = new List<NativeComposerNode>();
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var watch = Stopwatch.StartNew();
        while (queue.TryDequeue(out var item))
        {
            if (nodes.Count >= 32 || watch.Elapsed > TimeSpan.FromSeconds(2)) throw new ImageAutomationException("image_surface_unavailable");
            var node = item.Element;
            var id = ReadRuntimeId(node);
            if (!ids.Add(id)) throw new ImageAutomationException("image_surface_unavailable");
            nodes.Add(new(id, item.Parent, node.ControlType.ToString(), node.Name,
                node.Properties.ClassName.ValueOrDefault ?? "", node.Properties.AriaRole.ValueOrDefault ?? ""));
            for (var child = walker.GetFirstChild(node); child is not null; child = walker.GetNextSibling(child))
            {
                queue.Enqueue((child, id));
                if (queue.Count > 32) throw new ImageAutomationException("image_surface_unavailable");
            }
        }
        return NativeComposerValue.Read(value, placeholder, nodes);
    }
    void Invoke(NativeImageTarget target, AutomationElement element, CancellationToken cancellation)
        => windowAccess.Perform(target, cancellation, () => InvokePattern(element, cancellation));

    void SetValue(NativeImageTarget target, AutomationElement element, string value, CancellationToken cancellation, Action? dispatching = null)
        => windowAccess.Perform(target, cancellation, () =>
        {
            if (!element.IsEnabled || element.IsOffscreen || !element.Patterns.Value.IsSupported)
                throw new ImageAutomationException("image_surface_unavailable");
            var pattern = element.Patterns.Value.Pattern;
            if (pattern.IsReadOnly.Value) throw new ImageAutomationException("image_surface_unavailable");
            cancellation.ThrowIfCancellationRequested();
            dispatching?.Invoke();
            pattern.SetValue(value);
        });

    static void InvokePattern(AutomationElement element, CancellationToken cancellation)
    {
        if (!element.IsEnabled || element.IsOffscreen || !element.Patterns.Invoke.IsSupported) throw new ImageAutomationException("image_surface_unavailable");
        var pattern = element.Patterns.Invoke.Pattern;
        cancellation.ThrowIfCancellationRequested();
        pattern.Invoke();
    }
    static NativeImageNode? GlobalImages(IReadOnlyList<NativeImageNode> nodes)
    {
        var matches = nodes.Where(x => x.Role == "Button" && x.Visible && x.Enabled && x.Name is "图像" or "Images").ToArray();
        return matches.Length == 1 ? matches[0] : null;
    }
    static bool HasLogin(IReadOnlyList<NativeImageNode> nodes) => nodes.Any(x => x.Role == "Button" && x.Visible && x.Name is "登录" or "注册" or "Log in" or "Sign up");
    static bool IsPreviewDialog(string name) => NativeImageEvidence.IsPreviewDialog(name);
    static bool ImageHome(Frame frame) => !HasLogin(frame.Nodes) && WritableEdit(frame) is { } edit && NativeImagePage.IsHome(frame.Nodes, edit.Id);
    static bool ChatGptProduct(Frame frame) => ImageHome(frame) || frame.Nodes.Any(x => x.Role == "Button" && x.Visible
        && x.Name is "切换模式，当前模式：ChatGPT" or "Switch mode, current mode: ChatGPT");
    // The updated desktop client can render its ChatGPT Work product while exposing no
    // Images navigation or model picker at all. That is a readable product surface with a
    // missing image page, not a request to change modes.
    internal static bool IsWorkSurface(IReadOnlyList<NativeImageNode> nodes) => nodes.Any(x => x.Role == "Button" && x.Visible
        && x.Name is "切换模式，当前模式：ChatGPT 工作" or "Switch mode, current mode: ChatGPT Work");
    // A locked Windows desktop can leave the signed-in renderer's interactive labels
    // unreadable. This shape recognizes that renderer state: a normal window with one
    // writable composer and no product marker. UnavailableReason additionally requires
    // an unreadable input desktop before reporting a lock; login and readable-mode trees
    // retain the ordinary mode requirement.
    internal static bool IsLockedOrUnlabeledProduct(IReadOnlyList<NativeImageNode> nodes, bool hasWritableComposer) =>
        !HasLogin(nodes) && GlobalImages(nodes) is null
        && !nodes.Any(x => x.Role == "Button" && x.Visible && x.Name is "切换模式，当前模式：ChatGPT" or "Switch mode, current mode: ChatGPT")
        && hasWritableComposer;
    // An unlabeled product tree alone does not prove the desktop is locked: an updated
    // client can render a complete, unlabeled non-image product while unlocked. Only a
    // desktop that cannot be opened as the input desktop turns that shape into a
    // lock-specific diagnosis; every other case keeps the ordinary mode requirement.
    internal static string UnavailableReason(IReadOnlyList<NativeImageNode> nodes, bool hasWritableComposer, bool inputDesktopReadable) =>
        !inputDesktopReadable && IsLockedOrUnlabeledProduct(nodes, hasWritableComposer) ? "windows_locked" : "chatgpt_mode_required";
    internal static string ProbeUnavailableReason(IReadOnlyList<NativeImageNode> nodes, bool hasWritableComposer, bool inputDesktopReadable) =>
        IsWorkSurface(nodes) ? "image_surface_unavailable" : UnavailableReason(nodes, hasWritableComposer, inputDesktopReadable);
    static NativeImageNode? WritableEdit(Frame frame)
    {
        var candidates = frame.Nodes.Where(x => x.Role == "Edit" && x.Visible && x.Enabled
            && frame.Elements[x.Id].Patterns.Value.IsSupported && !frame.Elements[x.Id].Patterns.Value.Pattern.IsReadOnly.Value).ToArray();
        return candidates.Length == 1 ? candidates[0] : null;
    }

    Frame Capture(NativeImageTarget target, CancellationToken cancellation, Conversation? conversation = null)
        => CaptureComplete(target, cancellation, conversation);

    Frame CaptureComplete(NativeImageTarget target, CancellationToken cancellation, Conversation? conversation,
        Action? onDiscard = null, TimeSpan? timeout = null)
        => NativeImageFrameReadiness.Read(() =>
        {
            // Discarding a stale provider snapshot must rebuild the whole tree.
            // Never retry an action or reuse nodes from the incomplete traversal.
            var frame = CaptureOnce(target, cancellation, conversation);
            RequireWindow(target, cancellation);
            if (conversation is not null && (frame.DocumentId != conversation.DocumentId || HasLogin(frame.Nodes)))
                throw new ImageAutomationException("conversation_changed");
            return frame;
        }, cancellation, onDiscard, timeout);

    Frame CaptureOnce(NativeImageTarget target, CancellationToken cancellation, Conversation? conversation)
    {
        RequireWindow(target, cancellation);
        automation ??= new UIA3Automation { ConnectionTimeout = TimeSpan.FromSeconds(2), TransactionTimeout = TimeSpan.FromSeconds(2) };
        var root = automation.FromHandle(target.Handle);
        var walker = automation.TreeWalkerFactory.GetControlViewWalker();
        var elements = new Dictionary<string, AutomationElement>(StringComparer.Ordinal);
        var nodes = new List<NativeImageNode>();
        var namedGroups = new HashSet<string>(StringComparer.Ordinal);
        var queue = new Queue<(AutomationElement Element, string? Parent)>();
        queue.Enqueue((root, null));
        var watch = Stopwatch.StartNew();
        while (queue.TryDequeue(out var item))
        {
            cancellation.ThrowIfCancellationRequested();
            if (nodes.Count >= 4096 || watch.Elapsed > TimeSpan.FromSeconds(7)) throw new ImageAutomationException("image_surface_unavailable");
            var element = item.Element;
            // The fresh Chromium document can expose a node before UIA assigns its
            // runtime identity. Preparation may wait only before document binding;
            // never invent an identity or omit that node from the captured frame.
            var id = ReadRuntimeId(element);
            if (!elements.TryAdd(id, element)) throw new ImageAutomationException("image_surface_unavailable");
            var role = element.ControlType.ToString();
            // Only transient, bounded matching values; account fields, edit values and arbitrary message text are never exported.
            var name = "";
            if (role is "Button" or "Text" or "Menu" or "MenuItem" or "Window" or "Group" or "Hyperlink" or "TabItem" or "Edit")
            {
                var label = element.Name;
                if (role == "Group" && label.Length != 0) namedGroups.Add(id);
                if (role == "Hyperlink" ? KnownHyperlinkLabel(label) : KnownLabel(label)) name = label;
                else if (role == "Text" && conversation is not null && label.Length <= 200_000
                    && !conversation.Before.Contains(id) && (conversation.UserHeadingId is not null || conversation.UserId is null || id == conversation.UserId)
                    && NativeImageEvidence.MatchesHash(label, conversation.PromptSha256)) name = label;
            }
            var bounds = element.BoundingRectangle;
            string? speaker = null;
            if (name is "你说：" or "You said:" or "ChatGPT 说：" or "ChatGPT said:")
                speaker = NativeImageEvidence.SpeakerFromHeading(name, element.Properties.HeadingLevel.ValueOrDefault == HeadingLevel.Level4,
                    element.Properties.AriaRole.ValueOrDefault);
            var availability = ReadAvailability(element.Properties.IsOffscreen, element.Properties.IsEnabled);
            if (role == "Image")
            {
                var label = element.Name;
                if (NativeImageEvidence.IsGeneratedImageLabel(label)) name = label;
            }
            nodes.Add(new(id, item.Parent, role, name, availability.Visible, availability.Enabled, bounds.Width, bounds.Height, speaker));
            var child = walker.GetFirstChild(element);
            while (child is not null)
            {
                queue.Enqueue((child, id));
                child = walker.GetNextSibling(child);
                if (queue.Count > 4096) throw new ImageAutomationException("image_surface_unavailable");
            }
        }
        var scoped = NativeImageFrame.Capture(nodes);
        return new(scoped.Nodes.ToList(), scoped.Nodes.ToDictionary(x => x.Id, x => elements[x.Id], StringComparer.Ordinal), scoped.DocumentId,
            scoped.HasAdditionalContent || scoped.Nodes.Any(x => namedGroups.Contains(x.Id)));
    }

    internal static (bool Visible, bool Enabled) ReadAvailability(IAutomationProperty<bool> offscreen, IAutomationProperty<bool> enabled)
    {
        // The observed top-level Window provider omits IsOffscreen. Keep its children in
        // the tree, but never make a node with missing visibility/enabled metadata actionable.
        var visible = offscreen.TryGetValue(out var isOffscreen) && !isOffscreen;
        var interactive = enabled.TryGetValue(out var isEnabled) && isEnabled;
        return (visible, interactive);
    }

    internal static bool KnownHyperlinkLabel(string label) => NativeImageEvidence.IsPreviewDownload(label)
        || NativeImageEvidence.IsPreviewClose(label) || NativeImageEvidence.IsGenerating(label);

    internal static bool KnownLabel(string label) => NativeImageEvidence.IsPreviewDownload(label) || NativeImageEvidence.IsPreview(label)
        || NativeImageEvidence.IsPreviewClose(label)
        || NativeImageEvidence.IsGeneratedImageLabel(label)
        || NativeImageEvidence.IsGenerating(label) || IsPreviewDialog(label)
        || NativeImagePreparation.IsCodexName(label) || NativeImagePreparation.IsChatOption(label)
        || label is "显示侧边栏" or "Show sidebar" or "更多" or "More"
            or "我的图像" or "My images" or "My Images" or "描述新图像" or "Describe a new image" or "Describe an image"
            or "图像" or "Images" or "切换模式，当前模式：ChatGPT" or "Switch mode, current mode: ChatGPT"
            or "选择 ChatGPT 模型" or "Choose a ChatGPT model" or "Select ChatGPT model" or "登录" or "注册" or "Log in" or "Sign up"
            or "发送" or "Send" or "Send prompt" or "Send message"
            or "你说：" or "You said:" or "ChatGPT 说：" or "ChatGPT said:";

    static string ReadRuntimeId(AutomationElement element, string unavailableReason = "image_surface_unavailable")
        => NativeRuntimeIdentity.Read(element.Properties.RuntimeId.ValueOrDefault,
            () => ((UIA3FrameworkAutomationElement)element.FrameworkAutomationElement).NativeElement.GetRuntimeId(), unavailableReason);

    internal NativeImageTarget DiscoverSource(IReadOnlyList<NativeImageTarget> targets, nint foreground)
        => NativeImagePreparation.SelectSource(targets, sourceTarget, foreground);

    internal ImageSurfaceProbe ProbeSource(IReadOnlyList<NativeImageTarget> targets, nint foreground, Func<NativeImageTarget, ImageSurfaceProbe> read)
    {
        NativeImageTarget target;
        try { target = DiscoverSource(targets, foreground); }
        catch (ImageAutomationException error) when (sourceTarget is null && error.Reason == "ambiguous_chatgpt_windows")
        {
            // When another app is foreground, only a unique verified product surface
            // can be selected. Unknown provider failures and multiple valid surfaces
            // remain ambiguous; package identity and enumeration order are insufficient.
            var qualified = new List<NativeImageTarget>();
            var codex = new List<NativeImageTarget>();
            foreach (var candidate in targets)
            {
                var candidateProbe = read(candidate);
                if (candidateProbe.Available && candidateProbe.Reason == "codex_source") codex.Add(candidate);
                else if (candidateProbe.Available) qualified.Add(candidate);
                else if (candidateProbe.Reason != "chatgpt_mode_required") return candidateProbe;
            }
            // The File > New Window command belongs to a process, not a
            // conversation. Identical Codex sources from one process can
            // launch it. No existing window receives text or navigation.
            if (qualified.Count == 0 && codex.Count > 0)
            {
                if (codex.Select(x => (x.ProcessId, x.Started)).Distinct().Count() != 1)
                    throw new ImageAutomationException("ambiguous_chatgpt_windows");
                qualified.Add(codex.MaxBy(x => x.Handle)!);
            }
            if (qualified.Count == 0) return new(false, "chatgpt_mode_required");
            if (qualified.Count != 1) throw new ImageAutomationException("ambiguous_chatgpt_windows");
            sourceTarget = qualified[0];
            return new(true, "ready");
        }
        var probe = read(target);
        if (probe.Available) sourceTarget = target;
        return probe.Available && probe.Reason == "codex_source" ? new(true, "ready") : probe;
    }

    ImageSurfaceProbe ProbeTarget(NativeImageTarget target, CancellationToken cancellation)
    {
        var frame = Capture(target, cancellation);
        var available = !HasLogin(frame.Nodes) && (NativeImagePreparation.HasCodex(frame.Nodes)
            || ImageHome(frame) || ChatGptProduct(frame) && (GlobalImages(frame.Nodes) is not null
                || NativeImagePreparation.Button(frame.Nodes, "更多", "More") is not null));
        if (!available)
            return new(false, ProbeUnavailableReason(frame.Nodes, WritableEdit(frame) is not null, InputDesktopReadable()));
        if (IsIconic(target.Handle)) return new(false, "image_surface_unavailable");
        return new(true, NativeImagePreparation.HasCodex(frame.Nodes) ? "codex_source" : "ready");
    }

    NativeImageTarget Discover(CancellationToken cancellation)
    {
        var probe = ProbeSource(DiscoverTargets(), GetForegroundWindow(), target => ProbeTarget(target, cancellation));
        return probe.Available ? sourceTarget! : throw new ImageAutomationException(probe.Reason);
    }

    static List<NativeImageTarget> DiscoverTargets()
    {
        var candidates = new List<NativeImageTarget>();
        foreach (var process in Process.GetProcessesByName("ChatGPT"))
        {
            using (process)
            {
                try
                {
                    if (PackageVersion(process) is null) continue;
                    EnumWindows((window, _) =>
                    {
                        GetWindowThreadProcessId(window, out var id);
                        if (id == process.Id && IsWindowVisible(window) && GetWindow(window, 4) == 0)
                            candidates.Add(new(window, process.Id, process.StartTime.ToUniversalTime()));
                        return true;
                    }, 0);
                }
                catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException) { }
            }
        }
        return candidates;
    }
    void OpenNewWindow(NativeImageTarget target, CancellationToken cancellation)
    {
        var elements = new Dictionary<string, AutomationElement>(StringComparer.Ordinal);
        IReadOnlyList<NativeMenuNode> ReadMenu()
        {
            RequireWindow(target, cancellation);
            var root = automation!.FromHandle(target.Handle);
            var walker = automation.TreeWalkerFactory.GetControlViewWalker();
            var nodes = new List<NativeMenuNode>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            // Fetch the native menu controls first, then include their real
            // ancestors and all documents. Reading an entire conversation here
            // can outlast the transient File menu on a large Codex thread.
            var rootId = ReadRuntimeId(root, "independent_window_unavailable");
            var watch = Stopwatch.StartNew();
            var controls = root.FindAllDescendants(cf => cf.ByControlType(ControlType.Document)
                .Or(cf.ByControlType(ControlType.MenuBar)).Or(cf.ByControlType(ControlType.Menu)).Or(cf.ByControlType(ControlType.MenuItem)));
            foreach (var control in controls)
            {
                var element = control;
                for (var depth = 0; ; depth++)
                {
                    cancellation.ThrowIfCancellationRequested();
                    if (depth >= 64 || nodes.Count >= 4096 || watch.Elapsed > TimeSpan.FromSeconds(4))
                        throw new ImageAutomationException("independent_window_unavailable");
                    var id = ReadRuntimeId(element, "independent_window_unavailable");
                    if (!seen.Add(id)) break;
                    var parent = id == rootId ? null : walker.GetParent(element) ?? throw new ImageAutomationException("independent_window_unavailable");
                    var parentId = parent is null ? null : ReadRuntimeId(parent, "independent_window_unavailable");
                    elements[id] = element;
                    var role = element.ControlType.ToString();
                    var name = "";
                    if (role is "Menu" or "MenuItem")
                    {
                        var label = element.Name;
                        if (label is "文件" or "File" or "新建窗口" or "New Window") name = label;
                    }
                    var availability = ReadAvailability(element.Properties.IsOffscreen, element.Properties.IsEnabled);
                    var automationId = element.Properties.AutomationId.ValueOrDefault ?? "";
                    if (automationId is not ("application-menu-content" or "application-menu-trigger-file-menu" or "application-menu-trigger-edit-menu"
                        or "application-menu-trigger-view-menu" or "application-menu-trigger-help-menu")) automationId = "";
                    var ariaRole = element.Properties.AriaRole.ValueOrDefault == "menubar" ? "menubar" : "";
                    nodes.Add(new(new(id, parentId, role, name, availability.Visible, availability.Enabled),
                        element.Patterns.ExpandCollapse.IsSupported, element.Patterns.Invoke.IsSupported, automationId, ariaRole));
                    if (parent is null) break;
                    element = parent;
                }
            }
            if (!seen.Contains(rootId)) throw new ImageAutomationException("independent_window_unavailable");
            return nodes;
        }
        NativeWindowMenu.CreateWindow(ReadMenu, id =>
        {
            RequireWindow(target, cancellation);
            var file = elements[id];
            if (file.ControlType != ControlType.MenuItem || file.AutomationId != "application-menu-trigger-file-menu"
                || file.Name is not ("文件" or "File") || !file.IsEnabled || file.IsOffscreen || !file.Patterns.ExpandCollapse.IsSupported)
                throw new ImageAutomationException("independent_window_unavailable");
            var pattern = file.Patterns.ExpandCollapse.Pattern;
            windowAccess.Perform(target, cancellation, () =>
            {
                cancellation.ThrowIfCancellationRequested();
                var state = pattern.ExpandCollapseState.Value;
                if (state == ExpandCollapseState.Expanded) return;
                if (state != ExpandCollapseState.Collapsed)
                    throw new ImageAutomationException("independent_window_unavailable");
                try { pattern.Expand(); }
                catch (InvalidOperationException) { throw new ImageAutomationException("independent_window_unavailable"); }
            });
        }, id =>
        {
            RequireWindow(target, cancellation);
            var command = elements[id];
            if (command.ControlType != ControlType.MenuItem || command.Name is not ("新建窗口" or "New Window"))
                throw new ImageAutomationException("independent_window_unavailable");
            var walker = automation!.TreeWalkerFactory.GetControlViewWalker();
            var parent = walker.GetParent(command);
            var menuFound = false;
            for (var depth = 0; parent is not null && depth < 32; depth++, parent = walker.GetParent(parent))
            {
                if (parent.ControlType == ControlType.Document) break;
                if (parent.ControlType == ControlType.Menu && parent.AutomationId == "application-menu-content" && parent.Name is "文件" or "File")
                { menuFound = true; break; }
            }
            if (!menuFound) throw new ImageAutomationException("independent_window_unavailable");
            Invoke(target, command, cancellation);
        }, id =>
        {
            try
            {
                RequireWindow(target, CancellationToken.None);
                windowAccess.Perform(target, CancellationToken.None, () => elements[id].Patterns.ExpandCollapse.Pattern.Collapse());
            }
            catch (Exception error) when (error is ImageAutomationException or COMException or InvalidOperationException or FlaUIException or TimeoutException) { }
        }, cancellation);
    }

    static string? PackageVersion(Process process)
    {
        uint length = 0;
        if (GetPackageFullName(process.Handle, ref length, null) != 122 || length > 1024) return null;
        var full = new StringBuilder((int)length);
        return GetPackageFullName(process.Handle, ref length, full) == 0 ? QualifyingPackageVersion(full.ToString()) : null;
    }
    public static string? QualifyingPackageVersion(string package)
    {
        var match = Regex.Match(package, @"^OpenAI\.(?:ChatGPT(?:-Desktop)?|Codex)_([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)_(?:x64|arm64|x86|neutral)__2p2nqsd0c76g0$", RegexOptions.CultureInvariant);
        return match.Success ? match.Groups[1].Value : null;
    }
    static NativeWindowIdentity? ReadWindowIdentity(nint window)
    {
        if (!IsWindow(window)) return null;
        GetWindowThreadProcessId(window, out var id);
        try
        {
            using var process = Process.GetProcessById(id);
            return new(window, id, process.StartTime.ToUniversalTime(), PackageVersion(process) is not null, IsIconic(window));
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
        { return null; }
    }

    void RequireWindow(NativeImageTarget target, CancellationToken cancellation) => windowAccess.Require(target, cancellation);

    void RefreshBlankWindow(NativeImageTarget target, CancellationToken cancellation)
    {
        // Some maximized Electron windows keep a blank renderer until their
        // first normal-to-maximized transition. This handles only the new HWND.
        if (IsZoomed(target.Handle))
        {
            windowAccess.Perform(target, cancellation, () => ShowWindowAsync(target.Handle, 9));
            try { Task.Delay(650, cancellation).GetAwaiter().GetResult(); }
            finally { windowAccess.Perform(target, CancellationToken.None, () => ShowWindowAsync(target.Handle, 3)); }
            return;
        }
        NativeImageWindowLayout.Refresh(target, windowAccess, current =>
        {
            if (!GetWindowRect(current.Handle, out var bounds)) throw new ImageAutomationException("image_surface_unavailable");
            return new(bounds.Left, bounds.Top, checked(bounds.Right - bounds.Left), checked(bounds.Bottom - bounds.Top));
        }, (current, bounds) =>
        {
            if (!SetWindowPos(current.Handle, 0, bounds.Left, bounds.Top, bounds.Width, bounds.Height, NativeImageWindowLayout.PositionFlags))
                throw new ImageAutomationException("image_surface_unavailable");
        }, token => Task.Delay(TimeSpan.FromMilliseconds(500), token).GetAwaiter().GetResult(), cancellation);
    }

    internal static bool OwnedSaveDialog(nint window, nint targetWindow, Func<nint, nint> owner)
    {
        var visited = new HashSet<nint> { window };
        for (var depth = 0; depth < 32; depth++)
        {
            window = owner(window);
            if (window == 0 || !visited.Add(window)) return false;
            if (window == targetWindow) return true;
        }
        return false;
    }

    AutomationElement? SaveDialog(NativeImageTarget target)
    {
        var dialogs = new List<nint>();
        EnumWindows((window, _) =>
        {
            if (!IsWindowVisible(window)) return true;
            // A shared process can host unrelated conversations and Save As dialogs.
            if (!OwnedSaveDialog(window, target.Handle, handle => GetWindow(handle, 4))) return true;
            var element = automation!.FromHandle(window);
            if (element.Name is "另存为" or "Save As") dialogs.Add(window);
            return true;
        }, 0);
        if (dialogs.Count > 1) throw new ImageAutomationException("download_dialog_unavailable");
        if (dialogs.Count == 0) return null;
        return automation!.FromHandle(dialogs[0]);
    }
    public void Dispose() { lock (uiGate) { automation?.Dispose(); automation = null; } }

    delegate bool EnumWindowProc(nint window, nint parameter);
    [DllImport("wtsapi32.dll", ExactSpelling = true)] static extern bool WTSQuerySessionInformationW(nint server, int sessionId, int infoClass, out nint buffer, out int bytes);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(nint buffer);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowProc callback, nint parameter);
    [DllImport("user32.dll")] static extern bool IsChild(nint parent, nint child);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(nint window);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(nint window, int command);
    [DllImport("user32.dll")] static extern bool IsZoomed(nint window);
    [DllImport("user32.dll")] static extern bool IsIconic(nint window);
    [StructLayout(LayoutKind.Sequential)]
    struct WindowRect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(nint window, out WindowRect bounds);
    [DllImport("user32.dll")] static extern bool SetWindowPos(nint window, nint insertAfter, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern bool IsWindow(nint window);
    [DllImport("user32.dll")] static extern nint GetWindow(nint window, uint command);
    [DllImport("user32.dll")] static extern nint GetForegroundWindow();
    [DllImport("user32.dll", SetLastError = true)] static extern nint OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] static extern bool CloseDesktop(nint desktop);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(nint window, out int process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetPackageFullName(nint process, ref uint length, StringBuilder? fullName);
}
