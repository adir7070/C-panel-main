import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getBillingAlerts, type BillingAlert } from "../../api/quotes";
import { useAuth } from "../../context/AuthContext";

/** Monthly quote charges that need a person: a declined charge (it retries
 *  daily, 3 tries), past due, or no saved card. Admins see every client,
 *  managers only their own (the server scopes it). Admins also see the
 *  fixed-price quotes whose prepaid months end within a week and whose going
 *  on waits for them to say whether the condition held. Hidden when empty. */
export function BillingAlertsBanner() {
  const { agent } = useAuth();
  const [alerts, setAlerts] = useState<BillingAlert[]>([]);

  useEffect(() => {
    if (!agent) return;
    let ctrl: AbortController | null = null;
    const load = () => {
      ctrl?.abort();
      ctrl = new AbortController();
      getBillingAlerts(ctrl.signal).then(setAlerts).catch(() => { /* keep the last list */ });
    };
    load();
    const timer = window.setInterval(load, 5 * 60_000);
    window.addEventListener("focus", load);
    return () => {
      ctrl?.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [agent]);

  const failures = alerts.filter(a => a.kind !== "decision");
  const decisions = alerts.filter(a => a.kind === "decision");
  if (alerts.length === 0) return null;

  return (
    <>
    {decisions.length > 0 && (
      <div role="status" style={{
        margin: "var(--s-3) var(--s-5) 0", padding: "10px 14px", borderRadius: "var(--r-3)",
        background: "#FFF8E6", border: "1px solid #F2D58A", color: "#8A5A00", fontSize: 13,
        display: "flex", gap: 10, alignItems: "flex-start", flexWrap: "wrap",
      }}>
        <strong style={{ whiteSpace: "nowrap" }}>⏳ {decisions.length === 1 ? "הצעה אחת מחכה להחלטה" : `${decisions.length} הצעות מחכות להחלטה`}: האם התנאי להמשך התקיים?</strong>
        <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {decisions.map(a => (
            <Link key={a.quoteId} to={`/clients/${encodeURIComponent(a.phone)}/personal_catalog`}
              style={{ color: "#8A5A00", background: "#fff", border: "1px solid #F2D58A", borderRadius: 999, padding: "1px 10px", textDecoration: "none" }}
              title={a.condition || undefined}>
              {a.clientName} · הצעה {a.quoteNo} · {a.periodEnded
                ? "התקופה הסתיימה"
                : `התקופה מסתיימת ${a.nextChargeAt ? new Date(a.nextChargeAt).toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem", day: "2-digit", month: "2-digit" }) : ""}`}
            </Link>
          ))}
        </span>
      </div>
    )}
    {failures.length > 0 && (
    <div role="alert" style={{
      margin: "var(--s-3) var(--s-5) 0", padding: "10px 14px", borderRadius: "var(--r-3)",
      background: "#FEF2F2", border: "1px solid #FECACA", color: "#991B1B", fontSize: 13,
      display: "flex", gap: 10, alignItems: "flex-start", flexWrap: "wrap",
    }}>
      <strong style={{ whiteSpace: "nowrap" }}>⚠️ {failures.length === 1 ? "חיוב חודשי אחד דורש טיפול" : `${failures.length} חיובים חודשיים דורשים טיפול`}:</strong>
      <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {failures.map(a => (
          <Link key={a.quoteId} to={`/clients/${encodeURIComponent(a.phone)}/personal_catalog`}
            style={{ color: "#991B1B", background: "#fff", border: "1px solid #FECACA", borderRadius: 999, padding: "1px 10px", textDecoration: "none" }}
            title={a.lastError || undefined}>
            {a.clientName} · הצעה {a.quoteNo} · {a.status === "past_due" ? "נעצר אחרי 3 ניסיונות" : a.status === "needs_card" ? "אין כרטיס שמור" : `נכשל ${a.failedAttempts}/${a.maxTries}`}
          </Link>
        ))}
      </span>
    </div>
    )}
    </>
  );
}
