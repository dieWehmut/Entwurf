using Entwurf.Bridge;
using Xunit;

namespace Entwurf.Bridge.Tests;

public sealed class NativeImageLockedDiagnosticTests
{
    static NativeImageFrame Frame(bool images, bool mode)
    {
        var nodes = new List<NativeImageNode>
        {
            new("doc", null, "Document", ""), new("root", "doc", "Group", ""),
            new("row", "root", "Group", ""), new("composer", "row", "Edit", "")
        };
        if (images) nodes.Add(new("images", "root", "Button", "图像"));
        if (mode) nodes.Add(new("mode", "root", "Button", "切换模式，当前模式：ChatGPT"));
        return NativeImageFrame.Capture(nodes);
    }

    [Fact]
    public void A_readable_but_unlabeled_window_matches_the_lock_shape()
    {
        Assert.True(WindowsImageSurface.IsLockedOrUnlabeledProduct(Frame(images: false, mode: false).Nodes, hasWritableComposer: true));
    }

    [Fact]
    public void A_window_without_any_writable_composer_is_not_claimed_as_locked()
    {
        var nodes = new[] { new NativeImageNode("doc", null, "Document", ""), new NativeImageNode("root", "doc", "Group", "") };
        var frame = NativeImageFrame.Capture(nodes);
        Assert.False(WindowsImageSurface.IsLockedOrUnlabeledProduct(frame.Nodes, hasWritableComposer: false));
    }

    [Fact]
    public void A_visible_login_surface_is_not_reclassified_as_locked()
    {
        var frame = NativeImageFrame.Capture(Frame(images: false, mode: false).Nodes
            .Append(new NativeImageNode("login", "root", "Button", "登录")).ToArray());
        Assert.False(WindowsImageSurface.IsLockedOrUnlabeledProduct(frame.Nodes, hasWritableComposer: true));
    }

    [Fact]
    public void A_mode_marker_keeps_the_ordinary_missing_images_result()
    {
        Assert.False(WindowsImageSurface.IsLockedOrUnlabeledProduct(Frame(images: false, mode: true).Nodes, hasWritableComposer: true));
    }

    [Fact]
    public void An_unlocked_complete_but_unlabeled_surface_stays_a_mode_request()
    {
        Assert.Equal("chatgpt_mode_required", WindowsImageSurface.UnavailableReason(Frame(images: false, mode: false).Nodes, hasWritableComposer: true, inputDesktopReadable: true));
    }

    [Fact]
    public void A_locked_desktop_with_the_same_unlabeled_surface_is_reported_as_locked()
    {
        Assert.Equal("windows_locked", WindowsImageSurface.UnavailableReason(Frame(images: false, mode: false).Nodes, hasWritableComposer: true, inputDesktopReadable: false));
    }

    [Fact]
    public void A_locked_desktop_never_turns_a_login_surface_into_a_lock_report()
    {
        var frame = NativeImageFrame.Capture(Frame(images: false, mode: false).Nodes
            .Append(new NativeImageNode("login", "root", "Button", "登录")).ToArray());
        Assert.Equal("chatgpt_mode_required", WindowsImageSurface.UnavailableReason(frame.Nodes, hasWritableComposer: true, inputDesktopReadable: false));
    }

    [Fact]
    public void A_locked_desktop_never_turns_a_readable_mode_marker_into_a_lock_report()
    {
        Assert.Equal("chatgpt_mode_required", WindowsImageSurface.UnavailableReason(Frame(images: false, mode: true).Nodes, hasWritableComposer: true, inputDesktopReadable: false));
    }

    [Fact]
    public void A_readable_chatgpt_work_surface_is_a_missing_image_page_not_a_mode_request()
    {
        var nodes = Frame(images: false, mode: false).Nodes
            .Append(new NativeImageNode("work", "root", "Button", "切换模式，当前模式：ChatGPT 工作")).ToArray();
        Assert.True(WindowsImageSurface.IsWorkSurface(nodes));
        Assert.Equal("image_surface_unavailable", WindowsImageSurface.ProbeUnavailableReason(nodes, hasWritableComposer: true, inputDesktopReadable: true));
    }

    [Fact]
    public void An_unlabeled_surface_without_the_work_marker_keeps_the_mode_result()
    {
        var nodes = Frame(images: false, mode: false).Nodes;
        Assert.False(WindowsImageSurface.IsWorkSurface(nodes));
        Assert.Equal("chatgpt_mode_required", WindowsImageSurface.ProbeUnavailableReason(nodes, hasWritableComposer: true, inputDesktopReadable: true));
    }
}
