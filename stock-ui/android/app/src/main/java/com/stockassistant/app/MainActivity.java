package com.stockassistant.app;

import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import androidx.activity.EdgeToEdge;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(AppUpdaterPlugin.class);
        registerPlugin(LocalNetworkPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        applySafeAreaInsets();
    }

    /**
     * Edge-to-edge draws the WebView under the status/navigation bars. Pad the
     * root view by the real system-bar insets so the top bar (including the
     * hamburger menu) stays tappable and the composer clears the gesture bar.
     */
    private void applySafeAreaInsets() {
        View root = getWindow().getDecorView();
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, windowInsets) -> {
            Insets bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            boolean keyboardOverlays =
                (getWindow().getAttributes().softInputMode
                        & WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST)
                    == WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING;
            boolean keyboardVisible =
                !keyboardOverlays
                    && windowInsets.isVisible(WindowInsetsCompat.Type.ime());
            view.setPadding(
                bars.left,
                bars.top,
                bars.right,
                keyboardVisible ? ime.bottom : bars.bottom
            );
            WindowInsetsCompat.Builder builder = new WindowInsetsCompat.Builder(windowInsets)
                .setInsets(
                    WindowInsetsCompat.Type.systemBars()
                        | WindowInsetsCompat.Type.displayCutout(),
                    Insets.of(0, 0, 0, 0)
                );
            if (!keyboardOverlays) {
                builder.setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, 0));
                builder.setVisible(WindowInsetsCompat.Type.ime(), false);
            }
            return builder.build();
        });
        ViewCompat.requestApplyInsets(root);
    }
}
