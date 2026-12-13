package dev.entwurf.mobile;

import android.os.Bundle;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.lifecycle.ViewModelProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import dev.entwurf.mobile.MobileViewModel.Page;
import dev.entwurf.mobile.MobileViewModel.Screen;

public final class MainActivity extends ComponentActivity {
    private MobileViewModel model;
    private Page page;
    private EditText address, code, name, chapter;
    private LinearLayout rows;

    private final OnBackPressedCallback back = new OnBackPressedCallback(false) {
        @Override
        public void handleOnBackPressed() {
            model.back(page);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        setContentView(R.layout.activity_main);
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.container), (view, insets) -> {
            Insets area = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            view.setPadding(area.left, area.top, area.right, area.bottom);
            return insets;
        });
        address = findViewById(R.id.gateway);
        code = findViewById(R.id.code);
        name = findViewById(R.id.name);
        chapter = findViewById(R.id.chapter);
        rows = findViewById(R.id.rows);
        model = new ViewModelProvider(this).get(MobileViewModel.class);
        getOnBackPressedDispatcher().addCallback(this, back);
        findViewById(R.id.back).setOnClickListener(view -> model.back(page));
        findViewById(R.id.refresh).setOnClickListener(view -> model.refresh(page));
        findViewById(R.id.disconnect).setOnClickListener(view -> model.disconnect());
        findViewById(R.id.submit).setOnClickListener(view -> submit());
        for (EditText field : new EditText[]{code, name, chapter}) {
            field.setOnEditorActionListener((view, action, event) -> {
                if (action != EditorInfo.IME_ACTION_DONE) return false;
                submit();
                return true;
            });
        }
        model.state().observe(this, this::render);
    }

    private void submit() {
        if (page.screen == Screen.PAIR && address.getText().toString().trim().isEmpty()) {
            address.setError(getString(R.string.required));
            address.requestFocus();
            return;
        }
        EditText required = page.screen == Screen.PAIR ? code : name;
        String value = required.getText().toString().trim();
        if (value.isEmpty()) {
            required.setError(getString(R.string.required));
            required.requestFocus();
            return;
        }
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(required.getWindowToken(), 0);
        switch (page.screen) {
            case PAIR -> {
                code.setText("");
                model.pair(address.getText().toString(), value);
            }
            case PROJECTS -> model.createProject(value);
            case PROJECT -> model.createTask(page, value, chapter.getText().toString().trim());
            case TASK -> { }
        }
    }

    private void render(MobileViewModel.State state) {
        if (page != state.page) {
            if (page == null || page.screen != state.page.screen) {
                name.setText("");
                chapter.setText("");
                findViewById(R.id.container).requestFocus();
            }
            page = state.page;
            showPage();
            findViewById(R.id.scroll).scrollTo(0, 0);
        }
        back.setEnabled(state.busy || page.screen == Screen.PROJECT || page.screen == Screen.TASK);
        visible(R.id.error, state.error != 0);
        if (state.error != 0) {
            text(R.id.error).setText(state.error);
            findViewById(R.id.scroll).scrollTo(0, 0);
        }
        findViewById(R.id.progress).setVisibility(state.busy ? View.VISIBLE : View.INVISIBLE);
        for (int id : new int[]{R.id.submit, R.id.refresh, R.id.back, R.id.disconnect,
                R.id.gateway, R.id.code, R.id.name, R.id.chapter}) {
            findViewById(id).setEnabled(!state.busy);
        }
        for (int i = 0; i < rows.getChildCount(); i++) {
            rows.getChildAt(i).setEnabled(!state.busy);
        }
    }

    private void showPage() {
        boolean pairing = page.screen == Screen.PAIR;
        boolean projects = page.screen == Screen.PROJECTS;
        boolean project = page.screen == Screen.PROJECT;
        boolean task = page.screen == Screen.TASK;
        visible(R.id.pair_form, pairing);
        visible(R.id.help, pairing);
        visible(R.id.refresh, !pairing);
        visible(R.id.disconnect, !pairing);
        visible(R.id.back, project || task);
        visible(R.id.create_form, project || projects);
        visible(R.id.chapter, project);
        visible(R.id.submit, !task);
        visible(R.id.list_title, projects || project);
        visible(R.id.empty, false);
        visible(R.id.details, task);
        rows.removeAllViews();

        text(R.id.back).setText(task ? R.string.back_tasks : R.string.back_projects);
        text(R.id.name_label).setText(project ? R.string.task_title : R.string.project_name);
        name.setImeOptions(project ? EditorInfo.IME_ACTION_NEXT : EditorInfo.IME_ACTION_DONE);
        text(R.id.submit).setText(pairing ? R.string.pair : project ? R.string.new_task : R.string.new_project);
        switch (page.screen) {
            case PAIR -> {
                text(R.id.title).setText(R.string.pair_title);
                text(R.id.subtitle).setText(R.string.pair_intro);
            }
            case PROJECTS -> {
                text(R.id.title).setText(R.string.projects_title);
                text(R.id.subtitle).setText(R.string.projects_intro);
                showRows(page.projects, true);
            }
            case PROJECT -> {
                text(R.id.title).setText(page.project.optString("name"));
                text(R.id.subtitle).setText(getString(R.string.project_info, page.project.optString("folder")));
                showRows(page.project.optJSONArray("tasks"), false);
            }
            case TASK -> showTask(page.task);
        }
    }

    private void showRows(JSONArray items, boolean projects) {
        int count = items == null ? 0 : items.length();
        text(R.id.list_title).setText(getString(projects ? R.string.project_list : R.string.task_list, count));
        visible(R.id.empty, count == 0);
        text(R.id.empty).setText(projects ? R.string.empty_projects : R.string.empty_tasks);
        for (int i = 0; i < count; i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            View row = getLayoutInflater().inflate(R.layout.row, rows, false);
            TextView title = row.findViewById(R.id.row_name);
            TextView meta = row.findViewById(R.id.row_meta);
            title.setText(item.optString(projects ? "name" : "title"));
            if (projects) {
                meta.setText(getString(R.string.project_row, item.optInt("taskCount"), item.optString("folder")));
                row.setOnClickListener(v -> model.openProject(item.optString("key")));
            } else {
                meta.setText(getString(R.string.task_info, chapterName(item), taskState(item)));
                row.setOnClickListener(v -> model.openTask(page, item.optString("id")));
            }
            rows.addView(row);
        }
    }

    private String chapterName(JSONObject item) {
        return item.isNull("chapter") ? getString(R.string.no_chapter) : item.optString("chapter");
    }

    private String taskState(JSONObject item) {
        String state = item.optString("state");
        return switch (state) {
            case "DRAFT" -> "草稿";
            case "INGESTING" -> "解析中";
            case "IR_READY" -> "知识已就绪";
            case "PROMPT_READY" -> "提示已就绪";
            case "SENDING" -> "发送中";
            case "WAITING" -> "等待中";
            case "IMPORTING" -> "导入中";
            case "COMPILING" -> "编译中";
            case "VERIFYING" -> "校验中";
            case "NEEDS_REVIEW" -> "待审阅";
            case "APPROVED" -> "已确认";
            case "EXPORTED" -> "已导出";
            case "PAUSED" -> "已暂停";
            case "FAILED" -> "失败";
            case "CANCELLED" -> "已取消";
            default -> state;
        };
    }

    private void showTask(JSONObject task) {
        text(R.id.title).setText(task.optString("title"));
        text(R.id.subtitle).setText(getString(R.string.task_info,
                page.project.optString("name"), chapterName(task)));
        text(R.id.task_status).setText(getString(R.string.status_line,
                taskState(task), task.optInt("versionCount")));
        text(R.id.task_id).setText(task.optString("id"));
        String time = task.optString("updatedAt");
        text(R.id.task_time).setText(time.length() < 19 ? time : time.substring(0, 19).replace('T', ' '));
        JSONObject ir = task.optJSONObject("knowledge");
        text(R.id.knowledge).setText(ir == null ? getString(R.string.draft_help)
                : getString(R.string.knowledge, ir.optInt("sources"), ir.optInt("nodes"), ir.optInt("edges")));
    }

    private TextView text(int id) {
        return findViewById(id);
    }

    private void visible(int id, boolean visible) {
        findViewById(id).setVisibility(visible ? View.VISIBLE : View.GONE);
    }
}
