package dev.entwurf.mobile;

import android.app.Application;
import android.os.Handler;
import android.os.Looper;

import androidx.lifecycle.AndroidViewModel;
import androidx.lifecycle.LiveData;
import androidx.lifecycle.MutableLiveData;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Serializes session changes and network I/O. Only display state crosses to the UI. */
public final class MobileViewModel extends AndroidViewModel {
    enum Screen { PAIR, PROJECTS, PROJECT, TASK }

    static final class Page {
        final Screen screen;
        final JSONArray projects;
        final JSONObject project;
        final JSONObject task;

        Page(JSONArray projects, JSONObject project, JSONObject task) {
            this.projects = projects;
            this.project = project;
            this.task = task;
            screen = task != null ? Screen.TASK : project != null ? Screen.PROJECT
                    : projects != null ? Screen.PROJECTS : Screen.PAIR;
        }

        String key() throws JSONException {
            return project.getString("key");
        }

        // Recovery only has access to the visible page, never a pending write or its payload.
        Page reload(Gateway gateway) throws IOException, JSONException {
            return switch (screen) {
                case PROJECTS -> new Page(gateway.projects(), null, null);
                case PROJECT -> new Page(null, gateway.project(key()), null);
                case TASK -> new Page(null, project, gateway.task(key(), task.getString("id")));
                case PAIR -> this;
            };
        }
    }

    static final class State {
        final Page page;
        final boolean busy;
        final int error;
        final String origin;

        State(Page page, boolean busy, int error, String origin) {
            this.origin = origin;
            this.page = page;
            this.busy = busy;
            this.error = error;
        }
    }

    private interface Operation {
        Page run() throws IOException, JSONException;
    }

    private static final Page PAIR = new Page(null, null, null);
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final MutableLiveData<State> state = new MutableLiveData<>(new State(PAIR, false, 0, null));
    private final Handler main = new Handler(Looper.getMainLooper());
    private final SessionStore sessions;
    private Gateway gateway; // Accessed only on the worker.
    private boolean foreground;
    private long retryDelay = 4000;
    private final Runnable retry = () -> refresh(state.getValue().page);
    private final Runnable expire = () -> {
        State current = state.getValue();
        // A busy operation checks expiry again when publishing its result.
        if (!current.busy && current.page != PAIR) submit(() -> current.page);
    };

    public MobileViewModel(Application application) {
        super(application);
        sessions = new SessionStore(application);
        submit(() -> {
            gateway = sessions.load();
            return gateway == null ? PAIR : projects();
        });
    }

    void resume() {
        foreground = true;
        main.removeCallbacks(retry);
        refresh(state.getValue().page);
    }

    void pause() {
        foreground = false;
        main.removeCallbacks(retry);
    }

    void selectComputer() {
        State current = state.getValue();
        if (current.busy || current.page != PAIR) return;
        worker.execute(sessions::clear);
        state.setValue(new State(PAIR, false, 0, null));
    }

    LiveData<State> state() {
        return state;
    }

    void pair(String address, String code) {
        if (state.getValue().page != PAIR) return;
        submit(() -> {
            sessions.clear();
            gateway = Gateway.pair(address, code);
            sessions.save(gateway);
            return projects();
        });
    }

    private Page projects() throws IOException, JSONException {
        return new Page(gateway.projects(), null, null);
    }

    void home() {
        if (state.getValue().page != PAIR) submit(this::projects);
    }

    void preview(Page current, androidx.core.util.Consumer<android.graphics.Bitmap> result) {
        JSONObject image = current.task.optJSONObject("image");
        if (image == null) return;
        worker.execute(() -> {
            android.graphics.Bitmap bitmap = null;
            try {
                if (gateway != null && gateway.timeLeft() > 0) {
                    bitmap = gateway.preview(current.key(), current.task.getString("id"), image.getString("sha256"));
                }
            } catch (Exception ignored) {
                // Images are optional. A failed preview must leave the task usable.
            }
            android.graphics.Bitmap finalImage = bitmap;
            main.post(() -> {
                if (!worker.isShutdown() && state.getValue().page == current) result.accept(finalImage);
            });
        });
    }

    void createProject(String name) {
        submit(() -> new Page(null, gateway.createProject(name), null));
    }

    void openProject(String key) {
        submit(() -> new Page(null, gateway.project(key), null));
    }

    void createTask(Page parent, String title, String chapter) {
        submit(() -> {
            JSONObject task = gateway.createTask(parent.key(), title, chapter);
            return new Page(null, parent.project, task);
        });
    }

    void openTask(Page parent, String id) {
        submit(() -> new Page(null, parent.project, gateway.task(parent.key(), id)));
    }

    void refresh(Page current) {
        if (current != PAIR) submit(() -> current.reload(gateway));
    }

    void back(Page current) {
        if (current.screen == Screen.TASK) {
            submit(() -> new Page(null, gateway.project(current.key()), null));
        } else if (current.screen == Screen.PROJECT) {
            submit(this::projects);
        }
    }

    void disconnect() {
        submit(() -> {
            sessions.clear();
            try {
                gateway.disconnect();
            } finally {
                gateway = null;
            }
            return PAIR;
        });
    }

    private void submit(Operation operation) {
        State previous = state.getValue();
        if (previous.busy) return;
        main.removeCallbacks(retry);
        state.setValue(new State(previous.page, true, 0, previous.origin));
        worker.execute(() -> {
            int error;
            try {
                publish(operation.run(), 0);
                return;
            } catch (Gateway.Rejected failure) {
                error = switch (failure.status) {
                    case 401, 403 -> gateway == null ? R.string.bad_code : R.string.expired;
                    case 404, 409 -> R.string.unavailable;
                    default -> failure.status >= 500 && gateway != null
                            ? R.string.no_reply : R.string.invalid_input;
                };
                if (failure.status == 401 || failure.status == 403) {
                    sessions.clear();
                    gateway = null;
                }
            } catch (IllegalArgumentException failure) {
                error = R.string.bad_pairing;
            } catch (IOException | JSONException failure) {
                error = gateway == null ? R.string.connection_failed : R.string.no_reply;
            }
            if (gateway == null && previous.page != PAIR && error != R.string.expired) {
                error = R.string.disconnected_locally;
            }
            // A successful pairing has already consumed the code even if the
            // first project listing fails. Keep the session and offer refresh.
            Page page = gateway == null ? PAIR : previous.page == PAIR
                    ? new Page(new JSONArray(), null, null) : previous.page;
            publish(page, error);
        });
    }

    private void publish(Page page, int error) {
        long remaining = gateway == null ? 0 : gateway.timeLeft();
        if (gateway != null && remaining == 0) {
            sessions.clear();
            gateway = null;
            page = PAIR;
            error = R.string.expired;
        }
        State next = new State(page, false, error, gateway == null ? null : gateway.origin());
        main.post(() -> {
            if (worker.isShutdown()) return;
            main.removeCallbacks(expire);
            if (remaining > 0) main.postDelayed(expire, remaining);
            state.setValue(next);
            // Never enqueue the failed operation. Re-read the current page, even after a POST.
            if (next.error == R.string.no_reply && foreground) {
                main.postDelayed(retry, retryDelay);
                retryDelay = Math.min(retryDelay * 2, 30000);
            } else {
                retryDelay = 4000;
            }
        });
    }

    @Override
    protected void onCleared() {
        main.removeCallbacksAndMessages(null);
        worker.shutdown();
    }
}
