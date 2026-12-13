package dev.entwurf.mobile;

import android.content.Context;
import android.view.ContextThemeWrapper;
import android.view.LayoutInflater;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.concurrent.FutureTask;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

/** Measures the real layouts without network access or changing an existing session. */
@RunWith(AndroidJUnit4.class)
public class NarrowScreenTest {
    @Test
    public void pairingAndSessionActionsFitAt320dp() throws Exception {
        FutureTask<Void> check = new FutureTask<>(NarrowScreenTest::checkLayout, null);
        InstrumentationRegistry.getInstrumentation().runOnMainSync(check);
        check.get();
    }

    private static void checkLayout() {
        Context context = new ContextThemeWrapper(InstrumentationRegistry.getInstrumentation()
                .getTargetContext(), R.style.AppTheme);
        LayoutInflater inflater = LayoutInflater.from(context);
        View root = inflater.inflate(R.layout.activity_main, new FrameLayout(context), false);
        float density = context.getResources().getDisplayMetrics().density;
        int width = Math.round(320 * density);
        int height = Math.round(480 * density);
        LinearLayout devices = root.findViewById(R.id.devices);
        View row = inflater.inflate(R.layout.row, devices, false);
        ((TextView) row.findViewById(R.id.row_name)).setText("一台名字很长的电脑 Entwurf");
        ((TextView) row.findViewById(R.id.row_meta)).setText("局域网 · http://192.168.100.100:48124");
        devices.addView(row);
        root.findViewById(R.id.discovery).setVisibility(View.VISIBLE);
        root.findViewById(R.id.session_actions).setVisibility(View.GONE);
        root.findViewById(R.id.create_form).setVisibility(View.GONE);
        root.findViewById(R.id.details).setVisibility(View.GONE);
        root.findViewById(R.id.back).setVisibility(View.GONE);
        ((TextView) root.findViewById(R.id.submit)).setText(R.string.pair);
        measure(root, width, height);
        ScrollView scroll = root.findViewById(R.id.scroll);
        assertTrue(scroll.getHeight() > 0);
        assertTrue(scroll.getChildAt(0).getHeight() > scroll.getHeight());
        assertTrue(row.getWidth() <= width && row.getHeight() >= Math.round(48 * density));
        for (int id : new int[]{R.id.update, R.id.discover, R.id.submit}) {
            assertFits(root.findViewById(id), width);
        }

        root.findViewById(R.id.discovery).setVisibility(View.GONE);
        root.findViewById(R.id.pair_form).setVisibility(View.GONE);
        root.findViewById(R.id.session_actions).setVisibility(View.VISIBLE);
        measure(root, width, height);
        assertFits(root.findViewById(R.id.refresh), width);
        assertFits(root.findViewById(R.id.disconnect), width);
    }

    private static void measure(View root, int width, int height) {
        root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY));
        root.layout(0, 0, width, height);
    }

    private static void assertFits(TextView button, int width) {
        assertTrue(button.getWidth() > 0 && button.getRight() <= width);
        for (int line = 0; line < button.getLineCount(); line++) {
            assertEquals(0, button.getLayout().getEllipsisCount(line));
        }
    }
}
