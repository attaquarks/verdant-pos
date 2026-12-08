"use client";
import { PreferenceControls, useT } from "./preferences";
import Link from "next/link";
import {
  ArrowRight,
  Check,
  CircleDashed,
  Database,
  KeyRound,
  Settings2,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { Brand } from "./ui";

export function SetupView() {
  const t = useT();
  return (
    <div className="setup-page">
      <header className="setup-header">
        <Link href="/" className="brand-link">
          <Brand />
        </Link>
        <PreferenceControls />
        <span className="setup-environment">
          <CircleDashed size={14} />
          {t("Configuration required")}
        </span>
      </header>
      <main className="setup-main">
        <div className="setup-intro">
          <span className="eyebrow">{t("WELCOME TO VERDANT POS")}</span>
          <h1>
            {t("A considered workspace.")} <br />
            {t("A real connection first.")}
          </h1>
          <div className="setup-truth">
            <ShieldCheck size={19} />
            <span>
              {t("This installation is not ready yet. No shop information is shown here.")}
            </span>
          </div>
        </div>
        <section className="setup-checklist panel">
          <div className="panel-heading">
            <div>
              <h2>{t("Get your workspace running")}</h2>
            </div>
            <Settings2 size={21} className="muted" />
          </div>
          <ol className="setup-steps">
            <li>
              <span className="setup-step-number">01</span>
              <div>
                <h3>
                  <Database size={17} />
                  {t("Check installation readiness")}
                </h3>
                <p>
                  {t(
                    "Ask your administrator to check the installation instructions before continuing.",
                  )}
                </p>
              </div>
            </li>
            <li>
              <span className="setup-step-number">02</span>
              <div>
                <h3>
                  <KeyRound size={17} />
                  {t("Add your project configuration")}
                </h3>
                <p>
                  {t("Copy")} <code>.env.example</code> {t("to")} <code>.env.local</code>
                  {t(
                    ". Set the public project URL and publishable key, plus this application’s canonical URL.",
                  )}
                </p>
                <pre className="env-example">
                  <code>
                    {
                      "NEXT_PUBLIC_SUPABASE_URL=https://<project>.supabase.co\nNEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<publishable-key>\nSUPABASE_EXPECTED_ORIGIN=https://<project>.supabase.co\nNEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN=https://<project>.supabase.co\nAPP_URL=http://localhost:3000"
                    }
                  </code>
                </pre>
                <p>
                  {t(
                    "Both expected origins must match the project URL. Rebuild the application after changing the public origin.",
                  )}
                </p>
                <p className="setup-key-warning">
                  {t("Never put a service-role key, database password, or secret key in a")}{" "}
                  <code>NEXT_PUBLIC_</code> {t("variable.")}
                </p>
              </div>
            </li>
            <li>
              <span className="setup-step-number">03</span>
              <div>
                <h3>
                  <ShieldCheck size={17} />
                  {t("Configure authentication")}
                </h3>
                <p>
                  {t(
                    "Enable email authentication. Append each path to APP_URL and add both exact URLs separately to Supabase’s allowed redirect URLs:",
                  )}{" "}
                  <code>/auth/callback</code> {t("and the direct recovery URL")}{" "}
                  <code>/reset-password</code>.{" "}
                  {t("Password recovery goes directly to the reset-password URL.")}
                </p>
              </div>
            </li>
            <li>
              <span className="setup-step-number">04</span>
              <div>
                <h3>
                  <Terminal size={17} />
                  {t("Restart and create your shop")}
                </h3>
                <p>
                  {t(
                    "Restart the Next.js server after changing environment variables. Create an account, confirm your email if required, and complete the one-time shop setup.",
                  )}{" "}
                  {t("Ask your administrator to verify the installation before use.")}
                </p>
                <Link href="/login" className="button button--primary">
                  {t("Continue to sign in")} <ArrowRight size={16} />
                </Link>
              </div>
            </li>
          </ol>
        </section>
        <section className="setup-bottom">
          <div>
            <Check size={17} />
            <span>{t("Real authentication")}</span>
          </div>
          <div>
            <Check size={17} />
            <span>{t("Atomic stock & money records")}</span>
          </div>
          <div>
            <Check size={17} />
            <span>{t("No demo business data")}</span>
          </div>
        </section>
      </main>
      <footer className="setup-footer">
        <Brand small />
        <span>{t("Built for the business of every day.")}</span>
      </footer>
    </div>
  );
}
