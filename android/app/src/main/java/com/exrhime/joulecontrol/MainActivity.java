package com.exrhime.joulecontrol;

import android.app.Activity;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.AlphaAnimation;
import android.view.animation.Animation;
import android.view.animation.AnimationSet;
import android.view.animation.TranslateAnimation;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.net.URL;

/**
 * Joule Control — a premier shell around your own joule-control web app.
 * Old-money palette: racing green, ivory cream, antique gold, serif type.
 */
public class MainActivity extends Activity {

    private static final int GREEN = Color.parseColor("#0B2E24");
    private static final int GREEN_DEEP = Color.parseColor("#071F18");
    private static final int CREAM = Color.parseColor("#F5EFE0");
    private static final int GOLD = Color.parseColor("#C6A15B");
    private static final int GOLD_DARK = Color.parseColor("#9A7B3F");
    private static final String PREFS = "joule_control";
    private static final String KEY_URL = "app_url";

    private FrameLayout root;
    private WebView webView;
    private ProgressBar progress;
    private String appUrl;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(GREEN_DEEP);
        getWindow().setNavigationBarColor(GREEN_DEEP);

        root = new FrameLayout(this);
        root.setBackgroundColor(GREEN);
        setContentView(root);

        appUrl = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_URL, null);
        showSplash();
    }

    // ---------- Splash: gold serif wordmark fading in over deep green ----------

    private void showSplash() {
        LinearLayout splash = new LinearLayout(this);
        splash.setOrientation(LinearLayout.VERTICAL);
        splash.setGravity(Gravity.CENTER);
        splash.setBackgroundColor(GREEN);
        splash.setPadding(dp(40), dp(40), dp(40), dp(40));

        TextView crest = text("❦", 40, GOLD, true);
        crest.setGravity(Gravity.CENTER);

        TextView title = text("Joule Control", 42, CREAM, true);
        title.setGravity(Gravity.CENTER);
        title.setLetterSpacing(0.04f);

        View rule = new View(this);
        rule.setBackgroundColor(GOLD);
        LinearLayout.LayoutParams ruleLp = new LinearLayout.LayoutParams(dp(120), dp(1));
        ruleLp.gravity = Gravity.CENTER_HORIZONTAL;
        ruleLp.topMargin = dp(18);
        ruleLp.bottomMargin = dp(18);

        TextView sub = text("MAISON  ·  SOUS  VIDE", 13, GOLD, false);
        sub.setGravity(Gravity.CENTER);
        sub.setLetterSpacing(0.35f);

        splash.addView(crest);
        splash.addView(title);
        splash.addView(rule, ruleLp);
        splash.addView(sub);
        root.addView(splash, matchParent());

        splash.startAnimation(fadeRise(900, 0));
        crest.startAnimation(fadeRise(900, 150));
        title.startAnimation(fadeRise(900, 300));
        sub.startAnimation(fadeRise(900, 550));

        splash.postDelayed(() -> {
            AlphaAnimation out = new AlphaAnimation(1f, 0f);
            out.setDuration(450);
            out.setFillAfter(true);
            out.setAnimationListener(new SimpleListener() {
                @Override public void onAnimationEnd(Animation a) {
                    root.removeView(splash);
                    if (appUrl == null) showSetup();
                    else showWeb();
                }
            });
            splash.startAnimation(out);
        }, 1600);
    }

    // ---------- Setup: enter your app URL, old-money card ----------

    private void showSetup() {
        LinearLayout wrap = new LinearLayout(this);
        wrap.setOrientation(LinearLayout.VERTICAL);
        wrap.setGravity(Gravity.CENTER);
        wrap.setBackgroundColor(GREEN);
        wrap.setPadding(dp(28), dp(28), dp(28), dp(28));

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(28), dp(32), dp(28), dp(28));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(CREAM);
        bg.setCornerRadius(dp(6));
        bg.setStroke(dp(1), GOLD);
        card.setBackground(bg);

        TextView heading = text("Your Private App", 26, GREEN, true);
        heading.setGravity(Gravity.CENTER);
        TextView body = text("Enter the address of your Joule Control app — the one from your Cloudflare deploy, ending in workers.dev.", 15, Color.parseColor("#3A3A32"), false);
        body.setGravity(Gravity.CENTER);
        body.setPadding(0, dp(12), 0, dp(20));
        body.setLineSpacing(0, 1.25f);

        EditText input = new EditText(this);
        input.setHint("https://joule-control.you.workers.dev");
        input.setTextColor(GREEN);
        input.setHintTextColor(Color.parseColor("#8A8574"));
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setSingleLine(true);
        input.setPadding(dp(14), dp(12), dp(14), dp(12));
        GradientDrawable inputBg = new GradientDrawable();
        inputBg.setColor(Color.WHITE);
        inputBg.setCornerRadius(dp(4));
        inputBg.setStroke(dp(1), GOLD_DARK);
        input.setBackground(inputBg);
        if (appUrl != null) input.setText(appUrl);

        Button button = new Button(this);
        button.setText("Enter");
        button.setTextColor(CREAM);
        button.setTextSize(16);
        button.setTypeface(Typeface.create("serif", Typeface.BOLD));
        button.setLetterSpacing(0.12f);
        GradientDrawable btnBg = new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{Color.parseColor("#14532D"), GREEN});
        btnBg.setCornerRadius(dp(4));
        btnBg.setStroke(dp(1), GOLD);
        button.setBackground(btnBg);
        LinearLayout.LayoutParams btnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(54));
        btnLp.topMargin = dp(20);

        button.setOnClickListener(v -> {
            String url = input.getText().toString().trim();
            if (!url.startsWith("http")) url = "https://" + url;
            if (!isValidHttps(url)) {
                Toast.makeText(this, "That doesn't look like a valid https address.", Toast.LENGTH_LONG).show();
                return;
            }
            appUrl = url;
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, url).apply();
            root.removeView(wrap);
            showWeb();
        });

        card.addView(heading);
        card.addView(body);
        card.addView(input);
        card.addView(button, btnLp);
        wrap.addView(card);
        root.addView(wrap, matchParent());
        card.startAnimation(fadeRise(700, 0));
    }

    private boolean isValidHttps(String s) {
        try {
            URL u = new URL(s);
            return "https".equals(u.getProtocol()) && u.getHost() != null && u.getHost().contains(".");
        } catch (Exception e) {
            return false;
        }
    }

    // ---------- WebView ----------

    private void showWeb() {
        webView = new WebView(this);
        webView.setBackgroundColor(GREEN);
        webView.setAlpha(0f);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.getProgressDrawable().setColorFilter(GOLD, android.graphics.PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams progLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3), Gravity.TOP);

        webView.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView view, int p) {
                progress.setProgress(p);
                progress.setVisibility(p >= 100 ? View.GONE : View.VISIBLE);
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return false; // keep navigation inside the app
            }
            @Override public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                if (webView.getAlpha() == 0f) {
                    webView.animate().alpha(1f).setDuration(600).start();
                }
            }
        });

        // Long-press the top edge area via menu: use long-press on WebView for settings
        webView.setOnLongClickListener(v -> {
            showSettings();
            return true;
        });

        root.addView(webView, matchParent());
        root.addView(progress, progLp);
        webView.loadUrl(appUrl);
        Toast.makeText(this, "Long-press anywhere for settings", Toast.LENGTH_SHORT).show();
    }

    private void showSettings() {
        new android.app.AlertDialog.Builder(this)
                .setTitle("Joule Control")
                .setMessage(appUrl)
                .setPositiveButton("Reload", (d, w) -> { if (webView != null) webView.reload(); })
                .setNeutralButton("Change app address", (d, w) -> {
                    root.removeAllViews();
                    webView = null;
                    showSetup();
                })
                .setNegativeButton("Close", null)
                .show();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    // ---------- Helpers ----------

    private TextView text(String value, int sp, int color, boolean serif) {
        TextView t = new TextView(this);
        t.setText(value);
        t.setTextSize(sp);
        t.setTextColor(color);
        t.setTypeface(Typeface.create(serif ? "serif" : "sans-serif", Typeface.NORMAL));
        return t;
    }

    private Animation fadeRise(long duration, long delay) {
        AnimationSet set = new AnimationSet(true);
        AlphaAnimation fade = new AlphaAnimation(0f, 1f);
        TranslateAnimation rise = new TranslateAnimation(0, 0, dp(18), 0);
        set.addAnimation(fade);
        set.addAnimation(rise);
        set.setDuration(duration);
        set.setStartOffset(delay);
        set.setFillAfter(true);
        return set;
    }

    private FrameLayout.LayoutParams matchParent() {
        return new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private abstract static class SimpleListener implements Animation.AnimationListener {
        @Override public void onAnimationStart(Animation a) {}
        @Override public void onAnimationRepeat(Animation a) {}
    }
}
