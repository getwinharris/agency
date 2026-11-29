package in.bapx.agents;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.LinkedHashSet;
import java.util.Set;

public final class WorkspaceActivity extends Activity {
    private TextView status;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setGravity(Gravity.CENTER);
        content.setBackgroundColor(0xff0a0a0a);
        content.setPadding(dp(24), dp(24), dp(24), dp(24));

        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.bapx_agents_icon);
        logo.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        content.addView(logo, new LinearLayout.LayoutParams(dp(80), dp(80)));

        TextView title = new TextView(this);
        title.setGravity(Gravity.CENTER);
        title.setText("bapX Agents");
        title.setTextColor(Color.WHITE);
        title.setTextSize(28);
        content.addView(title);

        Button open = new Button(this);
        open.setText("Open workspace");
        open.setAllCaps(false);
        open.setOnClickListener(view -> openWorkspace());
        content.addView(open);

        status = new TextView(this);
        status.setTextColor(Color.WHITE);
        status.setGravity(Gravity.CENTER);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setVisibility(View.GONE);
        content.addView(status);
        setContentView(content);

        if (savedInstanceState == null) openWorkspace();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private static Intent httpsIntent(Uri uri) {
        return new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE);
    }

    private String preferredBrowser() {
        PackageManager packages = getPackageManager();
        // Discover a general web handler without resolving the actual workspace link.
        Intent probe = httpsIntent(Uri.parse("https://example.invalid/"));
        int defaultMatch = PackageManager.MATCH_DEFAULT_ONLY;
        ResolveInfo preferred = packages.resolveActivity(probe, defaultMatch);
        Set<String> browsers = new LinkedHashSet<>();
        for (ResolveInfo result : packages.queryIntentActivities(
                probe, defaultMatch | PackageManager.GET_RESOLVED_FILTER)) {
            IntentFilter filter = result.filter;
            if (result.activityInfo != null && filter != null
                    && filter.countDataAuthorities() == 0
                    && filter.countDataPaths() == 0
                    && filter.countDataSchemeSpecificParts() == 0) {
                browsers.add(result.activityInfo.packageName);
            }
        }
        if (preferred != null && preferred.activityInfo != null
                && browsers.contains(preferred.activityInfo.packageName)) {
            return preferred.activityInfo.packageName;
        }
        return browsers.isEmpty() ? null : browsers.iterator().next();
    }

    private void openWorkspace() {
        String browser = preferredBrowser();
        if (browser != null) {
            Uri workspace = Uri.parse(getString(R.string.workspace_url));
            Intent ordinary = httpsIntent(workspace).setPackage(browser);
            Intent service = new Intent("android.support.customtabs.action.CustomTabsService")
                    .setPackage(browser);
            if (getPackageManager().resolveService(service, 0) != null) {
                Intent tab = new Intent(ordinary);
                Bundle extras = new Bundle();
                extras.putBinder("android.support.customtabs.extra.SESSION", null);
                tab.putExtras(extras);
                if (launchInBrowser(tab)) return;
            }
            // Keep the explicit package even when Custom Tabs is unavailable.
            if (launchInBrowser(ordinary)) return;
        }
        status.setText("Install or enable a web browser to open your workspace.");
        status.setVisibility(View.VISIBLE);
    }

    private boolean launchInBrowser(Intent intent) {
        try {
            startActivity(intent);
            status.setVisibility(View.GONE);
            return true;
        } catch (ActivityNotFoundException | SecurityException error) {
            return false;
        }
    }
}
