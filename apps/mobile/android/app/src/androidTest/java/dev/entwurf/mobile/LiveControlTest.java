package dev.entwurf.mobile;

import android.os.Bundle;
import android.os.SystemClock;
import android.security.NetworkSecurityPolicy;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.net.MalformedURLException;
import java.net.URL;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/** Exercises the real Activity, HTTP client and computer. Leaves one native project for inspection. */
@RunWith(AndroidJUnit4.class)
public class LiveControlTest {
    private static String text(MainActivity activity, int id) {
        return ((TextView) activity.findViewById(id)).getText().toString();
    }

    private static void waitForPage(ActivityScenario<MainActivity> scenario, String title) {
        long deadline = SystemClock.elapsedRealtime() + 30000;
        AtomicBoolean ready = new AtomicBoolean();
        while (SystemClock.elapsedRealtime() < deadline) {
            scenario.onActivity(activity -> {
                if (activity.findViewById(R.id.progress).getVisibility() == View.VISIBLE) return;
                if (activity.findViewById(R.id.error).isShown()) fail(text(activity, R.id.error));
                ready.set(title.equals(text(activity, R.id.title)));
            });
            if (ready.get()) return;
            SystemClock.sleep(80);
        }
        fail("Timed out opening " + title);
    }

    private static void openRow(MainActivity activity, String name) {
        LinearLayout rows = activity.findViewById(R.id.rows);
        for (int i = 0; i < rows.getChildCount(); i++) {
            View row = rows.getChildAt(i);
            TextView title = row.findViewById(R.id.row_name);
            if (name.contentEquals(title.getText())) {
                assertTrue(row.performClick());
                return;
            }
        }
        fail("Missing row " + name);
    }

    @Test
    public void pairCreateAndReopen() throws MalformedURLException {
        Bundle arguments = InstrumentationRegistry.getArguments();
        String gateway = arguments.getString("gateway", "http://10.0.2.2:48124");
        String host = new URL(Gateway.normalizeOrigin(gateway)).getHost();
        NetworkSecurityPolicy policy = NetworkSecurityPolicy.getInstance();
        assertTrue("Android blocks HTTP to " + host, policy.isCleartextTrafficPermitted(host));
        assertFalse("Unexpected HTTP access to domains", policy.isCleartextTrafficPermitted("example.org"));
        String code = arguments.getString("code", "");
        assertTrue("Supply a fresh six-digit code via -e code", code.matches("[0-9]{6}"));
        String project = "手机验收 " + System.currentTimeMillis();
        String task = "抛物线与焦点";
        String chapter = "第二章";
        String projects = InstrumentationRegistry.getInstrumentation()
                .getTargetContext().getString(R.string.projects_title);
        AtomicReference<String> taskId = new AtomicReference<>();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            waitForPage(scenario, InstrumentationRegistry.getInstrumentation()
                    .getTargetContext().getString(R.string.pair_title));
            scenario.onActivity(activity -> {
                assertTrue(activity.findViewById(R.id.discover).isShown());
                assertTrue(activity.findViewById(R.id.update).isShown());
                ((TextView) activity.findViewById(R.id.gateway)).setText(gateway);
                ((TextView) activity.findViewById(R.id.code)).setText(code);
                assertTrue(activity.findViewById(R.id.submit).performClick());
            });
            waitForPage(scenario, projects);
            scenario.onActivity(activity -> {
                ((TextView) activity.findViewById(R.id.name)).setText(project);
                assertTrue(activity.findViewById(R.id.submit).performClick());
            });
            waitForPage(scenario, project);
            scenario.onActivity(activity -> {
                assertTrue(text(activity, R.id.subtitle).contains("entwurf-"));
                ((TextView) activity.findViewById(R.id.name)).setText(task);
                ((TextView) activity.findViewById(R.id.chapter)).setText(chapter);
                assertTrue(activity.findViewById(R.id.submit).performClick());
            });
            waitForPage(scenario, task);
            scenario.onActivity(activity -> {
                taskId.set(text(activity, R.id.task_id));
                assertTrue(!taskId.get().isEmpty());
                assertTrue(text(activity, R.id.subtitle).contains(chapter));
            });
            scenario.recreate();
            waitForPage(scenario, task);
            scenario.onActivity(activity -> activity.findViewById(R.id.back).performClick());
            waitForPage(scenario, project);
            scenario.onActivity(activity -> activity.findViewById(R.id.back).performClick());
            waitForPage(scenario, projects);
            scenario.onActivity(activity -> openRow(activity, project));
            waitForPage(scenario, project);
            scenario.onActivity(activity -> openRow(activity, task));
            waitForPage(scenario, task);
            scenario.onActivity(activity -> {
                assertEquals(taskId.get(), text(activity, R.id.task_id));
                assertTrue(text(activity, R.id.subtitle).contains(chapter));
                assertTrue(text(activity, R.id.task_status).contains("草稿"));
                activity.findViewById(R.id.disconnect).performClick();
            });
            waitForPage(scenario, InstrumentationRegistry.getInstrumentation()
                    .getTargetContext().getString(R.string.pair_title));
        }
    }
}
