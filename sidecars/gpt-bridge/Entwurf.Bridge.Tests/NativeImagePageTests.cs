using Entwurf.Bridge;
using Xunit;

namespace Entwurf.Bridge.Tests;

public sealed class NativeImagePageTests
{
    [Fact]
    public void The_observed_images_page_has_a_direct_page_heading_and_a_model_picker_in_its_composer()
    {
        Assert.True(NativeImagePage.IsHome(Home(), "composer"));
    }

    [Fact]
    public void An_old_chat_message_named_images_cannot_authorize_input_while_navigation_is_still_pending()
    {
        var oldChat = Home().Where(x => x.Id != "heading").Concat(new NativeImageNode[]
        {
            new("transcript", "main", "Group", ""), new("turn", "transcript", "Group", ""),
            new("old-user", "turn", "Group", ""), new("old-text", "old-user", "Text", "图像")
        }).ToArray();
        Assert.False(NativeImagePage.IsHome(oldChat, "composer"));
    }

    [Fact]
    public void A_model_picker_elsewhere_in_the_window_does_not_validate_this_composer()
    {
        var unrelatedPicker = Home().Select(x => x.Id == "model" ? x with { ParentId = "rail" } : x).ToArray();
        Assert.False(NativeImagePage.IsHome(unrelatedPicker, "composer"));
    }

    [Fact]
    public void The_native_26_1103_picker_wrapper_still_belongs_to_the_same_composer_row()
    {
        var wrapped = Home().Select(x => x.Id == "model" ? x with { ParentId = "model-wrap" } : x)
            .Append(new NativeImageNode("model-wrap", "composer-row", "Group", "")).ToArray();
        Assert.True(NativeImagePage.IsHome(wrapped, "composer"));
    }

    [Theory]
    [InlineData("elsewhere")]
    [InlineData("nested")]
    [InlineData("document")]
    [InlineData("hidden")]
    [InlineData("named")]
    public void An_unrelated_or_unobserved_picker_wrapper_cannot_authorize_input(string kind)
    {
        var wrapped = Home().Select(x => x.Id == "model" ? x with { ParentId = "model-wrap" } : x)
            .Append(new NativeImageNode("model-wrap", kind == "elsewhere" ? "rail" : kind == "nested" ? "intermediate" : "composer-row",
                kind == "document" ? "Document" : "Group", kind == "named" ? "other panel" : "", Visible: kind != "hidden"))
            .Append(new NativeImageNode("intermediate", "composer-row", "Group", "")).ToArray();
        Assert.False(NativeImagePage.IsHome(wrapped, "composer"));
    }

    [Fact]
    public void Two_model_pickers_in_the_composer_remain_ambiguous()
    {
        var wrapped = Home().Append(new NativeImageNode("model-wrap", "composer-row", "Group", ""))
            .Append(new NativeImageNode("other-model", "model-wrap", "Button", "选择 ChatGPT 模型")).ToArray();
        Assert.False(NativeImagePage.IsHome(wrapped, "composer"));
    }

    [Fact]
    public void An_images_page_with_a_reappearing_old_transcript_cannot_authorize_prompt_input()
    {
        var changed = Home().Append(new NativeImageNode("old-turn", "main", "Text", "你说：", Speaker: "user")).ToArray();
        Assert.False(NativeImagePage.IsHome(changed, "composer"));
    }

    [Theory]
    [InlineData("OpenAI.Codex_26.1027.3384.0_x64__2p2nqsd0c76g0", true)]
    [InlineData("OpenAI.ChatGPT_1.2.3.4_x64__2p2nqsd0c76g0", true)]
    [InlineData("OpenAI.Codex_26.1027.3384.0_x64__otherpublisher", false)]
    [InlineData("Untrusted.ChatGPT_1.2.3.4_x64__2p2nqsd0c76g0", false)]
    public void Package_discovery_accepts_only_the_known_publisher_and_expected_products(string package, bool qualifies)
    {
        Assert.Equal(qualifies, WindowsImageSurface.QualifyingPackageVersion(package) is not null);
    }

    static NativeImageNode[] Home() =>
    [
        new("doc", null, "Document", ""), new("root", "doc", "Group", ""), new("shell", "root", "Group", ""),
        new("rail", "shell", "Group", ""), new("images-nav", "rail", "Button", "图像"),
        new("main", "shell", "Group", ""), new("heading", "main", "Text", "图像"),
        new("composer-wrap", "main", "Group", ""), new("composer-row", "composer-wrap", "Group", ""),
        new("composer", "composer-row", "Edit", ""), new("model", "composer-row", "Button", "选择 ChatGPT 模型")
    ];

    [Fact]
    public void More_menu_can_close_only_if_gallery_and_image_composer_are_linked()
    {
        var modern = Home().Where(n => n.Id != "images-nav")
            .Select(n => n.Id == "composer" ? n with { Name = "描述新图像" } : n)
            .Append(new NativeImageNode("tabs", "main", "Tab", ""))
            .Append(new NativeImageNode("mine", "tabs", "TabItem", "我的图像")).ToArray();
        Assert.True(NativeImagePage.IsHome(modern, "composer"));
        Assert.False(NativeImagePage.IsHome(modern.Select(n => n.Id == "composer" ? n with { Name = "随心输入" } : n).ToArray(), "composer"));
        Assert.False(NativeImagePage.IsHome(modern.Select(n => n.Id == "tabs" ? n with { ParentId = "rail" } : n).ToArray(), "composer"));
        Assert.False(NativeImagePage.IsHome(modern.Append(new NativeImageNode("mine2", "tabs", "TabItem", "我的图像")).ToArray(), "composer"));
    }

    [Fact]
    public void Long_gallery_prompt_uses_the_send_row_above_the_single_child_scroll_frame()
    {
        var longEditor = Home().Select(n => n.Id == "composer" ? n with { Name = "描述新图像", ParentId = "scroll" } : n)
            .Append(new NativeImageNode("scroll", "composer-row", "Group", ""))
            .Append(new NativeImageNode("send", "composer-row", "Button", "发送")).ToArray();
        Assert.True(NativeImagePage.IsHome(longEditor, "composer"));
        Assert.Equal("composer-row", NativeImagePage.ComposerRow(longEditor, longEditor.Single(n => n.Id == "composer")));
        Assert.False(NativeImagePage.IsHome(longEditor.Append(new NativeImageNode("other", "scroll", "Text", "")).ToArray(), "composer"));
        Assert.False(NativeImagePage.IsHome(longEditor.Select(n => n.Id == "scroll" ? n with { Name = "other" } : n).ToArray(), "composer"));
    }
}
