import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

const api = import.meta.env.VITE_API_URL ?? "";
const roles = ["candidate", "administrator", "controller", "finance", "departments", "scanning"] as const;

type RazorpayPaymentResponse = {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
};

type RazorpayOptions = {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  handler: (response: RazorpayPaymentResponse) => void;
};

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => {
      open: () => void;
      on: (event: "payment.failed", handler: (response: { error: { description?: string } }) => void) => void;
    };
  }
}

function loadRazorpayCheckout() {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.id = "razorpay-checkout";
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      reject(new Error("Could not load Razorpay Checkout"));
    };
    document.body.appendChild(script);
  });
}

function App() {
  const [role, setRole] = useState<(typeof roles)[number]>("candidate");
  const [token, setToken] = useState(() => sessionStorage.getItem("accessToken") ?? "");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [authMode, setAuthMode] = useState<"setup" | "login">("setup");
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<(typeof roles)[number]>("candidate");
  const [candidateId, setCandidateId] = useState("CAND-1001");
  const [candidateName, setCandidateName] = useState("");
  const [candidateDateOfBirth, setCandidateDateOfBirth] = useState("");
  const [verificationToken, setVerificationToken] = useState("");
  const [applicationFeeStatus, setApplicationFeeStatus] = useState("");
  const [paymentLoading, setPaymentLoading] = useState(false);
  const [output, setOutput] = useState("");

  useEffect(() => {
    if (!token) return;
    fetch(`${api}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } })
      .then(async response => {
        if (!response.ok) throw new Error("session_expired");
        const result = await response.json();
        setUsername(result.user.username);
        setRole(result.user.role);
        setCandidateId(result.user.candidateId ?? "");
      })
      .catch(() => {
        sessionStorage.removeItem("accessToken");
        setToken("");
        setRole("candidate");
      });
  }, [token]);

  useEffect(() => {
    if (!token || role !== "candidate" || !candidateId) {
      setApplicationFeeStatus("");
      return;
    }
    let active = true;
    fetch(`${api}/api/applications/APP-${encodeURIComponent(candidateId)}`, {
      headers: { authorization: `Bearer ${token}` }
    }).then(async response => {
      if (response.status === 404) {
        if (active) setApplicationFeeStatus("");
        return;
      }
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `Application lookup failed (${response.status})`);
      if (active) setApplicationFeeStatus(result.fee_status);
    }).catch(error => {
      if (active) setOutput(JSON.stringify({ error: String(error) }, null, 2));
    });
    return () => { active = false; };
  }, [token, role, candidateId]);
  async function downloadAdmitCard() {
  try {
    const response = await fetch(
      `${api}/api/admit-cards/${encodeURIComponent(candidateId)}/download`,
      {
        headers: { authorization: `Bearer ${token}` }
      }
    );

    if (!response.ok) {
      const result = await response.json();
      throw new Error(result.error ?? "Download failed");
    }

    const pdf = await response.blob();
    const url = URL.createObjectURL(pdf);
    const link = document.createElement("a");

    link.href = url;
    link.download = `admit-card-${candidateId}.pdf`;
    document.body.appendChild(link);
    link.click();
    link.remove();

    URL.revokeObjectURL(url);
  } catch (error) {
    setOutput(JSON.stringify({ error: String(error) }, null, 2));
  }
}

  async function call(path: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body) headers["content-type"] = "application/json";
    const response = await fetch(`${api}${path}`, {
      method: body ? "POST" : "GET",
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
    const result = await response.json();
    if (response.ok && path === "/api/candidates/register") {
      setCandidateId(result.candidateId);
    }
    if (response.ok && path === "/api/applications") {
      setApplicationFeeStatus(result.feeStatus);
    }
    setOutput(JSON.stringify(result, null, 2));
  }

  async function authenticate() {
    const path = authMode === "setup" ? "/api/auth/setup" : "/api/auth/login";
    try {
      const response = await fetch(`${api}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `Authentication failed (${response.status})`);
      sessionStorage.setItem("accessToken", result.accessToken);
      setToken(result.accessToken);
      setRole(result.user.role);
      setCandidateId(result.user.candidateId ?? "");
      setPassword("");
      setOutput(JSON.stringify({ authenticated: true, user: result.user }, null, 2));
    } catch (error) {
      setOutput(JSON.stringify({ error: String(error) }, null, 2));
    }
  }

  async function createUser() {
    try {
      const response = await fetch(`${api}/api/auth/users`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ username: newUsername, password: newPassword, role: newRole })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `User creation failed (${response.status})`);
      setNewPassword("");
      setOutput(JSON.stringify(result, null, 2));
    } catch (error) {
      setOutput(JSON.stringify({ error: String(error) }, null, 2));
    }
  }

  async function makePayment() {
    if (!token) return;
    setPaymentLoading(true);
    try {
      const orderResponse = await fetch(`${api}/api/payments/orders`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` }
      });
      const order = await orderResponse.json();
      if (!orderResponse.ok) throw new Error(order.error ?? `Order creation failed (${orderResponse.status})`);
      if (!window.Razorpay) await loadRazorpayCheckout();
      if (!window.Razorpay) throw new Error("Razorpay Checkout did not initialize");
      const checkout = new window.Razorpay({
        key: order.keyId,
        amount: order.amount,
        currency: order.currency,
        name: "ParikshaHub",
        description: "Application fee",
        order_id: order.orderId,
        handler: async payment => {
          try {
            const response = await fetch(`${api}/api/payments/verify`, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
              body: JSON.stringify(payment)
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error ?? `Payment verification failed (${response.status})`);
            setApplicationFeeStatus(result.feeStatus);
            setOutput(JSON.stringify(result, null, 2));
          } catch (error) {
            setOutput(JSON.stringify({ error: String(error) }, null, 2));
          }
        }
      });
      checkout.on("payment.failed", response => {
        setOutput(JSON.stringify({ error: response.error.description ?? "Payment failed" }, null, 2));
      });
      checkout.open();
    } catch (error) {
      setOutput(JSON.stringify({ error: String(error) }, null, 2));
    } finally {
      setPaymentLoading(false);
    }
  }

  function logout() {
    sessionStorage.removeItem("accessToken");
    setToken("");
    setRole("candidate");
    setUsername("");
    setCandidateId("");
  }

  async function uploadFile(path: string, file: File) {
    try {
      const headers: Record<string, string> = { "content-type": file.type };
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await fetch(`${api}${path}`, {
        method: "PUT",
        headers,
        body: file
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `Upload failed (${response.status})`);
      setOutput(JSON.stringify(result, null, 2));
    } catch (error) {
      setOutput(JSON.stringify({ error: String(error) }, null, 2));
    }
  }

  return (
    <main style={{ maxWidth: 1100, margin: "32px auto", fontFamily: "system-ui", padding: 20 }}>
      <h1>ParikshaHub</h1>
      {token
        ? <nav style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span>Signed in as {username} ({role})</span>
          <button onClick={logout}>Sign out</button>
        </nav>
        : <section style={{ border: "1px solid #ddd", padding: 16, borderRadius: 8 }}>
          <h2>{authMode === "setup" ? "Initial administrator setup" : "Sign in"}</h2>
          <p>Initial setup is available only before the first account is created. Passwords must be at least 12 characters.</p>
          <label>Username <input value={username} onChange={event => setUsername(event.target.value)} autoComplete="username" /></label>
          <label style={{ marginLeft: 8 }}>Password <input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete={authMode === "setup" ? "new-password" : "current-password"} /></label>
          <button onClick={() => void authenticate()}>{authMode === "setup" ? "Create administrator" : "Sign in"}</button>
          <button onClick={() => setAuthMode(authMode === "setup" ? "login" : "setup")}>
            {authMode === "setup" ? "Use existing account" : "Initial setup"}
          </button>
        </section>
      }
      <section style={{ marginTop: 24, border: "1px solid #ddd", padding: 20, borderRadius: 8 }}>
        <h2>{role[0].toUpperCase() + role.slice(1)} console</h2>
        {(role !== "candidate" || candidateId) &&
          <label>Candidate ID <input value={candidateId} readOnly={role === "candidate"} onChange={event => setCandidateId(event.target.value)} /></label>
        }
        <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          {(role === "candidate" || role === "administrator" || role === "controller") &&
            <button disabled={!candidateId} onClick={() => call("/api/admit-cards/run", {
              runId: `site-${candidateId}`,
              candidateIds: [candidateId]
            })}>Generate Admit Card</button>
          }
          {(role === "candidate" || role === "administrator") && <>
            <button disabled={!candidateId} onClick={() => call(`/api/results/${encodeURIComponent(candidateId)}`)}>Result</button>
            <button disabled={!candidateId || !token} onClick={() => void downloadAdmitCard()}>
  Download Admit Card
</button>
          </>}
          <label>Admit card verification token <input value={verificationToken} onChange={event => setVerificationToken(event.target.value)} /></label>
          <button disabled={!verificationToken} onClick={() => call("/api/qr/check", { verificationToken })}>Verify admit card</button>
        </div>
        {token && role === "candidate" &&
          <div style={{ marginTop: 16, display: "flex", gap: 8, flexWrap: "wrap" }}>
            {!candidateId && <>
              <label>Full name <input value={candidateName} onChange={event => setCandidateName(event.target.value)} /></label>
              <label>Date of birth <input type="date" value={candidateDateOfBirth} onChange={event => setCandidateDateOfBirth(event.target.value)} /></label>
              <button disabled={!candidateName || !candidateDateOfBirth} onClick={() => call("/api/candidates/register", { name: candidateName, dateOfBirth: candidateDateOfBirth })}>Create candidate profile</button>
            </>}
            <button disabled={!candidateId} onClick={() => call("/api/applications", { districtPreferences: ["D1", "D2", "D3"], feeWaived: false })}>Submit application</button>
            {applicationFeeStatus && <span>Application fee: {applicationFeeStatus}</span>}
            {applicationFeeStatus === "pending" &&
              <button disabled={paymentLoading} onClick={() => void makePayment()}>{paymentLoading ? "Starting checkout..." : "Pay application fee"}</button>
            }
            <button disabled={!candidateId} onClick={() => call("/api/objections", { answerKeyVersion: 1, questionId: "Q1", proposedAnswers: [1], justification: "Review key" })}>Submit objection</button>
            <label>Upload photo <input disabled={!candidateId} type="file" accept="image/jpeg,image/png,image/webp" onChange={event => {
              const file = event.target.files?.[0];
              if (file) void uploadFile(`/api/candidates/${encodeURIComponent(candidateId)}/photo`, file);
            }} /></label>
          </div>
        }
        {role === "scanning" &&
          <div style={{ marginTop: 16 }}>
            <button onClick={() => call("/api/uploads/batch", { batchId: "DISTRICT-HUB-BATCH-1" })}>Upload batch</button>
            <button onClick={() => call("/api/sheets/SHEET-1/upload", { batchId: "DISTRICT-HUB-BATCH-1", candidateId, corrupt: false })}>Upload sheet</button>
            <label>Upload scanned sheet <input type="file" accept="image/jpeg,image/png,image/tiff,image/webp,application/pdf" onChange={event => {
              const file = event.target.files?.[0];
              if (file) void uploadFile("/api/sheets/SHEET-1/file", file);
            }} /></label>
          </div>
        }
        {role === "finance" &&
          <div style={{ marginTop: 16 }}>
            <p>Razorpay payments are confirmed by signed checkout responses and provider webhooks.</p>
            <button onClick={() => call(`/api/objections/O-${candidateId}/refund`, {})}>Refund objection</button>
          </div>
        }
        {role === "controller" &&
          <div style={{ marginTop: 16 }}>
            <button onClick={() => call("/api/notifications/send", { candidateId, channel: "sms" })}>Send result SMS</button>
            <button onClick={() => call("/api/results/publish", { ready: true, announcedAt: new Date().toISOString(), results: { [candidateId]: { revision: 1 } } })}>Publish result</button>
            <button onClick={() => call("/api/results/revision", { reason: "normalisation corrected", announcedAt: new Date().toISOString(), results: { [candidateId]: { revision: 2 } } })}>Publish revision</button>
            <button onClick={() => call("/api/answer-keys", { version: 1, answers: { Q1: [1] }, dropped: [], status: "provisional" })}>Publish answer key</button>
            <button onClick={() => call("/api/audit")}>View audit</button>
          </div>
        }
        {role === "administrator" &&
          <div style={{ marginTop: 16, display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button onClick={() => call(`/api/admit-cards/${encodeURIComponent(candidateId)}/reissue`, {})}>Urgent reissue</button>
            <button onClick={() => call("/api/notifications/send", { candidateId, channel: "sms" })}>Send result SMS</button>
            <button onClick={() => call("/api/answer-keys", { version: 2, answers: { Q1: [1, 2] }, dropped: [], status: "revised" })}>Publish revised key</button>
            <button onClick={() => call("/api/objections/OBJECTION-1/decide", { status: "accepted", decision: "Answer accepted" })}>Decide objection</button>
            <button onClick={() => call("/api/merit/rebuild", { revision: 1, candidates: [{ candidateId, normalisedMark: 80, wrongAnswers: 1, dateOfBirth: "2000-01-01" }] })}>Rebuild merit list</button>
            <label>Create user <input value={newUsername} onChange={event => setNewUsername(event.target.value)} placeholder="username" /></label>
            <input type="password" value={newPassword} onChange={event => setNewPassword(event.target.value)} placeholder="12+ character password" />
            <select value={newRole} onChange={event => setNewRole(event.target.value as (typeof roles)[number])}>
              {roles.map(value => <option key={value} value={value}>{value}</option>)}
            </select>
            <button onClick={() => void createUser()}>Create account</button>
          </div>
        }
        {role === "departments" &&
          <div style={{ marginTop: 16 }}>
            <button onClick={() => call("/api/departments/deliveries", { departmentId: "DPT-HEALTH", candidateIds: [candidateId], revision: 1 })}>Queue department delivery</button>
          </div>
        }
        <pre style={{ background: "#f6f8fa", padding: 16, minHeight: 120, overflow: "auto" }}>{output}</pre>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
