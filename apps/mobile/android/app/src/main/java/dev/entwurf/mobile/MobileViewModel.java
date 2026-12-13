package dev.entwurf.mobile;

import androidx.lifecycle.LiveData;
import androidx.lifecycle.MutableLiveData;
import androidx.lifecycle.ViewModel;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Retains the session through rotation without putting it in a Bundle or preferences. */
public final class MobileViewModel extends ViewModel {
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
    }

    static final class State {
        final Page page;
        final boolean busy;
        final int error;

        State(Page page, boolean busy, int error) {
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
    private final MutableLiveData<State> state = new MutableLiveData<>(new State(PAIR, false, 0));
    private Gateway gateway; // Accessed only on the worker.

    LiveData<State> state() {
        return state;
    }

    void pair(String address, String code) {
        submit(() -> {
            gateway = Gateway.pair(address, code);
            return projects();
        });
    }

    private Page projects() throws IOException, JSONException {
        return new Page(gateway.projects(), null, null);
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
        switch (current.screen) {
            case PROJECTS -> submit(this::projects);
            case PROJECT -> submit(() -> new Page(null, gateway.project(current.key()), null));
            case TASK -> openTask(current, current.task.optString("id"));
            case PAIR -> { }
        }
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
        state.setValue(new State(previous.page, true, 0));
        worker.execute(() -> {
            int error;
            try {
                state.postValue(new State(operation.run(), false, 0));
                return;
            } catch (Gateway.Rejected failure) {
                error = switch (failure.status) {
                    case 401 -> gateway == null ? R.string.bad_code : R.string.expired;
                    case 403, 404, 409 -> R.string.unavailable;
                    default -> R.string.invalid_input;
                };
                if (failure.status == 401) gateway = null;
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
            state.postValue(new State(page, false, error));
        });
    }

    @Override
    protected void onCleared() {
        worker.shutdown();
    }
}
