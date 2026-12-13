package dev.entwurf.mobile;

import android.content.ContextWrapper;
import android.os.Bundle;
import android.text.Editable;
import android.text.TextWatcher;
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

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import dev.diewehmut.companion.DeviceDiscovery;
import dev.diewehmut.companion.GithubUpdater;
import dev.entwurf.mobile.MobileViewModel.Page;
import dev.entwurf.mobile.MobileViewModel.Screen;

public final class MainActivity extends ComponentActivity {
    private MobileViewModel model;
    private Page page;
    private EditText address, code, name, chapter;
    private LinearLayout rows, devices;
    private final ExecutorService discovery = Executors.newSingleThreadExecutor();
    private Future<?> search;
    private int generation;

    private boolean settingsOpen, codeVisible;
    private long scannedExpiry;
    private android.widget.ImageView preview;
    private TextView previewStatus;
    private final androidx.activity.result.ActivityResultLauncher<com.journeyapps.barcodescanner.ScanOptions>
        scanner = registerForActivityResult(new com.journeyapps.barcodescanner.ScanContract(), result -> {
            if (result.getContents() == null) {
                toast(R.string.scan_cancelled);
                return;
            }
            if (page == null || page.screen != Screen.PAIR || !address.isEnabled()) return;
            try {
                dev.diewehmut.companion.PairingPayload payload =
                    dev.diewehmut.companion.PairingPayload.parse(result.getContents(), "Entwurf");
                model.selectComputer();
                address.setText(Gateway.normalizeOrigin(payload.address));
                code.setText(payload.code);
                scannedExpiry = payload.expiresAt;
                setCodeVisible(false);
                text(R.id.subtitle).setText(R.string.confirm_address);
                toast(R.string.confirm_address);
                findViewById(R.id.scroll).scrollTo(0, 0);
            } catch (IllegalArgumentException invalid) {
                code.setText("");
                toast(R.string.invalid_scan);
            }
        });

    private void toast(int resource) {
        android.widget.Toast.makeText(this, resource, android.widget.Toast.LENGTH_LONG).show();
    }

    private void setCodeVisible(boolean show) {
        codeVisible = show;
        int position = Math.max(code.getSelectionStart(), 0);
        code.setTransformationMethod(show ? null :
                android.text.method.PasswordTransformationMethod.getInstance());
        code.setSelection(Math.min(code.length(), position));
        android.widget.ImageButton eye = findViewById(R.id.toggle_code);
        eye.setImageResource(show ? R.drawable.ic_eye_off : R.drawable.ic_eye);
        eye.setContentDescription(getString(show ? R.string.conceal_pin : R.string.reveal_pin));
        eye.setSelected(show);
    }

    private void configureControls() {
        setCodeVisible(false);
        findViewById(R.id.toggle_code).setOnClickListener(v -> setCodeVisible(!codeVisible));
        code.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            public void onTextChanged(CharSequence s, int start, int before, int count) {}
            public void afterTextChanged(Editable s) { scannedExpiry = 0; }
        });
        visible(R.id.scan_pair, BuildConfig.TRUSTED_LAN);
        findViewById(R.id.scan_pair).setOnClickListener(v -> {
            if (!BuildConfig.TRUSTED_LAN || page.screen != Screen.PAIR) return;
            setCodeVisible(false);
            try {
                scanner.launch(new com.journeyapps.barcodescanner.ScanOptions()
                    .setDesiredBarcodeFormats(com.journeyapps.barcodescanner.ScanOptions.QR_CODE)
                    .setOrientationLocked(false).setBeepEnabled(false)
                    .setPrompt(getString(R.string.scan_instruction)));
            } catch (RuntimeException unsupported) { toast(R.string.scan_cancelled); }
        });
        findViewById(R.id.nav_projects).setOnClickListener(v -> {
            switchSettings(false);
            if (page.screen == Screen.PAIR) toast(R.string.pair_first);
            else if (page.screen != Screen.PROJECTS) model.home();
        });
        findViewById(R.id.nav_pair).setOnClickListener(v -> showConnection());
        findViewById(R.id.settings_pair).setOnClickListener(v -> showConnection());
        findViewById(R.id.nav_settings).setOnClickListener(v -> switchSettings(true));
        findViewById(R.id.settings_update).setOnClickListener(v -> GithubUpdater.check(this, "Entwurf"));
        text(R.id.settings_version).setText(BuildConfig.VERSION_NAME);
        preview = new android.widget.ImageView(this);
        preview.setContentDescription(getString(R.string.preview_image));
        preview.setAdjustViewBounds(true);
        preview.setScaleType(android.widget.ImageView.ScaleType.FIT_CENTER);
        previewStatus = new TextView(this);
        previewStatus.setTextColor(getColor(R.color.muted));
        previewStatus.setPadding(0, 16, 0, 18);
        LinearLayout details = findViewById(R.id.details);
        details.addView(preview, 0, new LinearLayout.LayoutParams(-1, -2));
        details.addView(previewStatus, 1);
        preview.setOnClickListener(v -> {
            if (preview.getDrawable() == null) return;
            android.widget.ImageView expanded = new android.widget.ImageView(this);
            expanded.setImageDrawable(preview.getDrawable());
            expanded.setAdjustViewBounds(true);
            expanded.setContentDescription(getString(R.string.preview_image));
            expanded.setBackgroundColor(android.graphics.Color.BLACK);
            android.app.Dialog dialog = new android.app.Dialog(this, android.R.style.Theme_Material_NoActionBar);
            dialog.setContentView(expanded);
            expanded.setOnClickListener(image -> dialog.dismiss());
            dialog.show();
        });
    }

    private void showConnection() {
        switchSettings(false);
        if (page.screen == Screen.PAIR) {
            findViewById(R.id.scroll).scrollTo(0, 0);
            return;
        }
        new android.app.AlertDialog.Builder(this).setTitle(R.string.nav_pair)
            .setMessage(getString(R.string.current_computer, model.state().getValue().origin))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.switch_computer, (dialog, which) -> model.disconnect()).show();
    }

    private void switchSettings(boolean open) {
        setCodeVisible(false);
        settingsOpen = open;
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(code.getWindowToken(), 0);
        findViewById(R.id.container).requestFocus();
        visible(R.id.settings_page, open);
        visible(R.id.scroll, !open);
        visible(R.id.update, !open);
        text(R.id.toolbar_title).setText(open ? R.string.nav_settings : R.string.app_name);
        updateNav();
        View target = findViewById(open ? R.id.settings_page : R.id.scroll);
        target.animate().cancel();
        target.setAlpha(.6f);
        target.animate().alpha(1f).setDuration(155).start();
    }

    private void updateNav() {
        boolean pairing = page.screen == Screen.PAIR;
        findViewById(R.id.nav_projects).setSelected(!settingsOpen && !pairing);
        findViewById(R.id.nav_pair).setSelected(!settingsOpen && pairing);
        findViewById(R.id.nav_settings).setSelected(settingsOpen);
        back.setEnabled(settingsOpen || model.state().getValue().busy ||
                page.screen == Screen.PROJECT || page.screen == Screen.TASK);
    }

    private void displayPreview(JSONObject task) {
        JSONObject image = task.optJSONObject("image");
        preview.setImageDrawable(null);
        preview.setVisibility(View.GONE);
        previewStatus.setVisibility(image == null ? View.GONE : View.VISIBLE);
        if (image == null) return;
        previewStatus.setText(R.string.loading_image);
        model.preview(page, bitmap -> {
            if (isFinishing() || isDestroyed()) return;
            if (bitmap == null) {
                previewStatus.setText(R.string.preview_failed);
                return;
            }
            preview.setImageBitmap(bitmap);
            preview.setVisibility(View.VISIBLE);
            previewStatus.setText(getString(R.string.preview_ready,
                image.optInt("width", bitmap.getWidth()), image.optInt("height", bitmap.getHeight())));
        });
    }

    private final OnBackPressedCallback back = new OnBackPressedCallback(false) {
        @Override
        public void handleOnBackPressed() {
            if (settingsOpen) switchSettings(false);
            else model.back(page);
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
        devices = findViewById(R.id.devices);
        model = new ViewModelProvider(this).get(MobileViewModel.class);
        getOnBackPressedDispatcher().addCallback(this, back);
        findViewById(R.id.update).setOnClickListener(view -> GithubUpdater.check(this, "Entwurf"));
        findViewById(R.id.discover).setOnClickListener(view -> discover(address.getText().toString()));
        address.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                if (code.length() != 0) code.setText("");
            }
        });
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
        configureControls();
        model.state().observe(this, this::render);
    }

    private void discover(String hint) {
        if (!BuildConfig.TRUSTED_LAN || page.screen != Screen.PAIR) return;
        cancelSearch();
        final int round = generation;
        text(R.id.discovery_status).setText(R.string.discovering);
        search = discovery.submit(() -> {
            try {
                JSONArray found = hint.isEmpty() ? DeviceDiscovery.find(this, "Entwurf", "")
                        : DeviceDiscovery.find(this, "Entwurf", hint);
                if (!Thread.currentThread().isInterrupted() && !hint.isEmpty()) {
                    retryRoutedHint(found, hint);
                }
                runOnUiThread(() -> showDevices(round, found));
            } catch (Exception failure) {
                runOnUiThread(() -> showDevices(round, null));
            }
        });
    }

    // A Wi-Fi-bound UDP send may succeed while bypassing the VPN subnet route.
    // Retry a missing private IP on the OS default route, keeping the shared protocol.
    private void retryRoutedHint(JSONArray found, String hint) throws Exception {
        String target;
        try {
            target = Gateway.normalizeOrigin(hint);
        } catch (IllegalArgumentException invalid) {
            return;
        }
        if (target.startsWith("http://127.0.0.1:")) return;
        for (int i = 0; i < found.length(); i++) {
            if (target.equals(found.getJSONObject(i).optString("address"))) return;
        }
        ContextWrapper routed = new ContextWrapper(this) {
            @Override public Object getSystemService(String name) {
                return CONNECTIVITY_SERVICE.equals(name) ? null : super.getSystemService(name);
            }
        };
        JSONArray replies = DeviceDiscovery.find(routed, "Entwurf", hint);
        for (int i = 0; i < replies.length(); i++) {
            JSONObject reply = replies.getJSONObject(i);
            if (target.equals(reply.optString("address"))) found.put(reply);
        }
    }

    private void showDevices(int round, JSONArray found) {
        if (round != generation || isFinishing() || isDestroyed()) return;
        for (int i = 0; found != null && i < found.length(); i++) {
            JSONObject device = found.optJSONObject(i);
            if (device == null) continue;
            String origin;
            try {
                origin = Gateway.normalizeOrigin(device.optString("address"));
            } catch (IllegalArgumentException invalid) {
                continue;
            }
            View row = getLayoutInflater().inflate(R.layout.row, devices, false);
            ((TextView) row.findViewById(R.id.row_name)).setText(device.optString("name"));
            ((TextView) row.findViewById(R.id.row_meta)).setText(getString(
                    R.string.device_info, device.optString("network"), origin));
            row.setEnabled(address.isEnabled());
            row.setOnClickListener(v -> {
                if (page.screen != Screen.PAIR || !address.isEnabled()) return;
                model.selectComputer();
                code.setText("");
                address.setText(origin);
                code.requestFocus();
                findViewById(R.id.scroll).scrollTo(0, 0);
            });
            devices.addView(row);
        }
        int count = devices.getChildCount();
        text(R.id.discovery_status).setText(found == null ? getString(R.string.discovery_error)
                : count == 0 ? getString(R.string.no_devices) : getString(R.string.select_device, count));
    }

    private void cancelSearch() {
        generation++;
        if (search != null) search.cancel(true);
        search = null;
        devices.removeAllViews();
    }

    @Override
    protected void onResume() {
        super.onResume();
        model.resume();
    }

    @Override
    protected void onPause() {
        setCodeVisible(false);
        model.pause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        cancelSearch();
        discovery.shutdownNow();
        super.onDestroy();
    }

    private void submit() {
        if (page.screen == Screen.PAIR && scannedExpiry != 0 && scannedExpiry <= System.currentTimeMillis()) {
            code.setText("");
            toast(R.string.invalid_scan);
            return;
        }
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
        updateNav();
        text(R.id.settings_status).setText(state.origin == null ? getString(R.string.settings_status_none) : state.origin);
        visible(R.id.connected_address, state.origin != null);
        text(R.id.connected_address).setText(state.origin);
        visible(R.id.error, state.error != 0);
        if (state.error != 0) {
            text(R.id.error).setText(state.error);
            findViewById(R.id.scroll).scrollTo(0, 0);
        }
        findViewById(R.id.progress).setVisibility(state.busy ? View.VISIBLE : View.INVISIBLE);
        for (int id : new int[]{R.id.submit, R.id.refresh, R.id.back, R.id.disconnect, R.id.discover,
                R.id.gateway, R.id.code, R.id.name, R.id.chapter, R.id.scan_pair, R.id.toggle_code,
                R.id.nav_projects, R.id.nav_pair, R.id.settings_pair}) {
            findViewById(id).setEnabled(!state.busy);
        }
        for (LinearLayout list : new LinearLayout[]{rows, devices}) {
            for (int i = 0; i < list.getChildCount(); i++) {
                list.getChildAt(i).setEnabled(!state.busy);
            }
        }
        if (!state.busy && page.screen == Screen.PAIR && search == null) discover("");
    }

    private void showPage() {
        setCodeVisible(false);
        preview.setImageDrawable(null);
        boolean pairing = page.screen == Screen.PAIR;
        boolean projects = page.screen == Screen.PROJECTS;
        boolean project = page.screen == Screen.PROJECT;
        boolean task = page.screen == Screen.TASK;
        visible(R.id.pair_form, pairing);
        visible(R.id.help, pairing);
        visible(R.id.discovery, pairing && BuildConfig.TRUSTED_LAN);
        if (!pairing) cancelSearch();
        visible(R.id.session_actions, !pairing);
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
        displayPreview(task);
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
