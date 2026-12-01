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
    public void A_readable_but_unlabeled_window_is_reported_as_locked_not_as_a_mode_request()
    {
        Assert.True(WindowsImageSurface.IsLockedOrUnlabeledProduct(Frame(images: false, mode: false)));
    }

    [Fact]
    public void A_window_without_any_writable_composer_is_not_claimed_as_locked()
    {
        var nodes = new[] { new NativeImageNode("doc", null, "Document", ""), new NativeImageNode("root", "doc", "Group", "") };
        var frame = NativeImageFrame.Capture(nodes);
        Assert.False(WindowsImageSurface.IsLockedOrUnlabeledProduct(frame));
    }

    [Fact]
    public void A_visible_login_surface_is_not_reclassified_as_locked()
    {
        var frame = NativeImageFrame.Capture(Frame(images: false, mode: false).Nodes
            .Append(new NativeImageNode("login", "root", "Button", "登录")).ToArray());
        Assert.False(WindowsImageSurface.IsLockedOrUnlabeledProduct(frame));
    }

    [Fact]
    public void A_mode_marker_keeps_the_ordinary_missing_images_result()
    {
        Assert.False(WindowsImageSurface.IsLockedOrUnlabeledProduct(Frame(images: false, mode: true)));
    }
}
