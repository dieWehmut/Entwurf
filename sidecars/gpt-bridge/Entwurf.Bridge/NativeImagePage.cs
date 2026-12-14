namespace Entwurf.Bridge;

public static class NativeImagePage
{
    // A scrollable multiline editor gains its own empty group in 26.1209.
    // Only unwrap a single-child image editor. Sibling panels must never
    // supply a missing model picker or Send button.
    internal static string? ComposerRow(IReadOnlyList<NativeImageNode> nodes, NativeImageNode edit)
    {
        if (edit.Name is not ("描述新图像" or "Describe a new image" or "Describe an image")) return edit.ParentId;
        var parent = nodes.FirstOrDefault(node => node.Id == edit.ParentId);
        if (parent is not { Role: "Group", Visible: true, Name: "", ParentId: not null }
            || nodes.Count(node => node.ParentId == parent.Id) != 1
            || !nodes.Any(node => node.Id == parent.ParentId && node.Role == "Group" && node.Visible)) return edit.ParentId;
        return parent.ParentId;
    }

    public static bool IsHome(IReadOnlyList<NativeImageNode> nodes, string editId)
    {
        if (HasTranscriptOrGeneration(nodes)) return false;
        var map = nodes.ToDictionary(x => x.Id, StringComparer.Ordinal);
        if (!map.TryGetValue(editId, out var edit) || edit.Role != "Edit" || !edit.Visible || !edit.Enabled) return false;
        var row = ComposerRow(nodes, edit);
        if (row is null) return false;
        if (nodes.Count(x => x.Role == "Button" && x.Visible && IsModelPicker(x.Name)
            && (x.ParentId == row || (x.ParentId is { } id && map.TryGetValue(id, out var wrapper)
                && wrapper.Role == "Group" && wrapper.Name == "" && wrapper.Visible && wrapper.ParentId == row))) != 1) return false;
        var navigation = nodes.Where(x => x.Role == "Button" && x.Visible && x.Enabled && x.Name is "图像" or "Images").ToArray();
        if (navigation.Length > 1) return false;
        var modern = edit.Name is "描述新图像" or "Describe a new image" or "Describe an image";
        if (navigation.Length == 0 && !modern) return false;
        var parentId = edit.ParentId;
        for (var ancestors = 0; parentId is not null && ancestors < 32 && map.TryGetValue(parentId, out var parent); ancestors++, parentId = parent.ParentId)
        {
            if (parent.Role != "Group" || !nodes.Any(x => x.ParentId == parent.Id && x.Role == "Text" && x.Visible && x.Name is "图像" or "Images")) continue;
            var cursor = parent;
            var depth = 0;
            while (cursor.Role != "Document" && depth < 5 && cursor.ParentId is { } id && map.TryGetValue(id, out var ancestor))
            { cursor = ancestor; depth++; }
            // Observed Images heading is a direct child of the main page panel (three groups below Document).
            // Transcript text and a model picker from another panel cannot authorize composer input.
            if (cursor.Role != "Document" || depth > 4) continue;
            if (navigation.Length == 1 && !NativeImageEvidence.IsWithin(navigation[0].Id, parent.Id, map)) return true;
            // Since 26.1209, More > Images vanishes after navigation. Bind
            // the named image composer and gallery tab to this same panel.
            if (modern && nodes.Count(tab => tab.Role == "TabItem" && tab.Visible
                && tab.Name is "我的图像" or "My images" or "My Images"
                && tab.ParentId is { } group && map.TryGetValue(group, out var tabs)
                && tabs.Role == "Tab" && tabs.Visible && tabs.ParentId == parent.Id) == 1) return true;
        }
        return false;
    }

    internal static bool HasTranscriptOrGeneration(IReadOnlyList<NativeImageNode> nodes) => nodes.Any(x =>
        x.Speaker is not null || x.Name is "你说：" or "You said:" or "ChatGPT 说：" or "ChatGPT said:"
        || NativeImageEvidence.IsGenerating(x.Name));

    public static bool IsModelPicker(string name) => name is "选择 ChatGPT 模型" or "Choose a ChatGPT model" or "Select ChatGPT model";
}
