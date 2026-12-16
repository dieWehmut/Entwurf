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
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

/** Serializes session changes and control requests; previews use a separate cancellable pool. */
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

    // One preview request. Cancelling interrupts its transfer and drops any late result.
    private static final class PreviewJob {
        final AtomicBoolean cancelled = new AtomicBoolean();
        volatile Future<?> future;

        void cancel() {
            cancelled.set(true);
            Future<?> running = future;
            if (running != null) running.cancel(true);
        }
    }

    private static final Page PAIR = new Page(null, null, null);
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ExecutorService previews = Executors.newCachedThreadPool();
    private final Object previewLock = new Object();
    private PreviewJob activePreview; // Guarded by previewLock.
    private boolean cleared; // Guarded by previewLock.
    private final MutableLiveData<State> state = new MutableLiveData<>(new State(PAIR, false, 0, null));
    private final Handler main = new Handler(Looper.getMainLooper());
    private final SessionStore sessions;
    private volatile Gateway gateway; // Written on the worker; previews only read it.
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
        cancelPreview();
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
        cancelPreview();
        if (image == null) return;
        final String key;
        final String id;
        final String sha256;
        try {
            key = current.key();
            id = current.task.getString("id");
            sha256 = image.getString("sha256");
        } catch (JSONException invalid) {
            return;
        }
        final Gateway session = gateway;
        PreviewJob job = new PreviewJob();
        synchronized (previewLock) {
            if (cleared) return;
            if (activePreview != null) activePreview.cancel();
            activePreview = job;
            try {
                job.future = previews.submit(() -> {
                    android.graphics.Bitmap bitmap = null;
                    try {
                        if (session != null && session.timeLeft() > 0) {
                            bitmap = session.preview(key, id, sha256);
                        }
                    } catch (Exception ignored) {
                        // Images are optional. A failed preview must leave the task usable.
                    }
                    if (job.cancelled.get() || Thread.currentThread().isInterrupted()) return;
                    android.graphics.Bitmap finalImage = bitmap;
                    main.post(() -> {
                        if (!job.cancelled.get() && !previews.isShutdown()
                                && state.getValue().page == current) {
                            result.accept(finalImage);
                        }
                    });
                });
            } catch (RejectedExecutionException shuttingDown) {
                activePreview = null;
            }
        }
    }

    private void cancelPreview() {
        synchronized (previewLock) {
            if (activePreview != null) {
                activePreview.cancel();
                activePreview = null;
            }
        }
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
        if (state.getValue().busy) return;
        cancelPreview();
        // Revoke local credentials before queueing network revocation; a slow or
        // unreachable desktop must never delay local sign-out.
        sessions.clear();
        submit(() -> {
            Gateway session = gateway;
            try {
                if (session != null) session.disconnect();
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
                    case 401 -> gateway == null ? R.string.bad_code : R.string.expired;
                    case 403, 404, 409 -> R.string.unavailable;
                    default -> failure.status >= 500 && gateway != null
                            ? R.string.no_reply : R.string.invalid_input;
                };
                if (failure.status == 401) {
                    sessions.clear();
                    gateway = null;
                    cancelPreview();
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
            cancelPreview();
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
        synchronized (previewLock) {
            cleared = true;
            if (activePreview != null) {
                activePreview.cancel();
                activePreview = null;
            }
        }
        worker.shutdownNow();
        previews.shutdownNow();
    }
}
