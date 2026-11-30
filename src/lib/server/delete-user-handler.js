const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const ADMIN_SCOPES = [
  "https://www.googleapis.com/auth/identitytoolkit",
  "https://www.googleapis.com/auth/datastore",
].join(" ");

let localDotEnvCache = null;

async function readLocalDotEnv(key) {
  try {
    if (typeof process === "undefined" || !process.versions?.node) return "";
    if (!localDotEnvCache) {
      localDotEnvCache = {};
      const fs = await import(/* @vite-ignore */ "node:fs");
      const path = await import(/* @vite-ignore */ "node:path");
      for (const filename of [".env", ".env.local"]) {
        const fullPath = path.resolve(process.cwd(), filename);
        if (!fs.existsSync(fullPath)) continue;
        const content = fs.readFileSync(fullPath, "utf8");
        for (const rawLine of content.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith("#")) continue;
          const eqIdx = line.indexOf("=");
          if (eqIdx <= 0) continue;
          const k = line.slice(0, eqIdx).trim();
          let v = line.slice(eqIdx + 1).trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
          }
          localDotEnvCache[k] = v;
        }
      }
    }
    return typeof localDotEnvCache[key] === "string" ? localDotEnvCache[key].trim() : "";
  } catch {
    return "";
  }
}

async function readEnv(key, env) {
  if (env && typeof env[key] === "string" && env[key].trim()) {
    return env[key].trim();
  }
  if (typeof process !== "undefined" && process.env && typeof process.env[key] === "string" && process.env[key].trim()) {
    return process.env[key].trim();
  }
  return await readLocalDotEnv(key);
}

function getFirestoreField(fields, key) {
  const val = fields?.[key];
  if (!val) return null;
  if ("stringValue" in val) return val.stringValue;
  if ("booleanValue" in val) return val.booleanValue;
  if ("timestampValue" in val) return val.timestampValue;
  if ("nullValue" in val) return null;
  return null;
}

function base64UrlEncode(input) {
  const bytes =
    typeof input === "string"
      ? new TextEncoder().encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function pemToArrayBuffer(pem) {
  const cleaned = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function parseServiceAccountCredentials(env) {
  const rawJson = await readEnv("FIREBASE_SERVICE_ACCOUNT_JSON", env);
  if (rawJson) {
    const parsed = JSON.parse(rawJson);
    if (parsed?.client_email && parsed?.private_key) {
      return {
        clientEmail: String(parsed.client_email).trim(),
        privateKey: String(parsed.private_key),
        projectId: String(parsed.project_id || "").trim(),
      };
    }
  }
  const clientEmail = await readEnv("FIREBASE_CLIENT_EMAIL", env);
  const privateKey = await readEnv("FIREBASE_PRIVATE_KEY", env);
  if (clientEmail && privateKey) {
    return {
      clientEmail,
      privateKey,
      projectId: (await readEnv("FIREBASE_PROJECT_ID", env)) || (await readEnv("VITE_FIREBASE_PROJECT_ID", env)),
    };
  }
  return null;
}

async function getGoogleAdminAccessToken({ clientEmail, privateKey }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: clientEmail,
      scope: ADMIN_SCOPES,
      aud: GOOGLE_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const unsignedToken = `${header}.${claimSet}`;
  const keyData = pemToArrayBuffer(privateKey);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    keyData,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(unsignedToken),
  );
  const assertion = `${unsignedToken}.${base64UrlEncode(signature)}`;

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => "");
    throw new Error(`Failed to obtain Google Admin access token (${tokenRes.status}): ${errText}`);
  }
  const tokenData = await tokenRes.json();
  if (!tokenData?.access_token) {
    throw new Error("Google OAuth2 response did not include an access_token.");
  }
  return tokenData.access_token;
}

async function verifyFirebaseAdministrator(idToken, apiKey, projectId) {
  if (!apiKey || !projectId) {
    throw new Error("Server Firebase configuration is incomplete.");
  }
  const lookupRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }),
    },
  );
  if (!lookupRes.ok) {
    return { authorized: false, status: 401, error: "Invalid or expired authentication token." };
  }
  const lookupData = await lookupRes.json();
  const authUser = lookupData?.users?.[0];
  if (!authUser?.localId || !authUser.emailVerified) {
    return { authorized: false, status: 403, error: "Verified administrator authentication is required." };
  }

  const uid = authUser.localId;
  const userDocRes = await fetch(
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/users/${encodeURIComponent(uid)}`,
    { headers: { Authorization: `Bearer ${idToken}` } },
  );
  if (!userDocRes.ok) {
    return { authorized: false, status: 403, error: "Unable to verify administrator profile." };
  }
  const userDoc = await userDocRes.json();
  const fields = userDoc?.fields || {};
  const role = getFirestoreField(fields, "role");
  const commandLevel = getFirestoreField(fields, "commandLevel");
  const accountStatus = getFirestoreField(fields, "accountStatus");
  const displayName = getFirestoreField(fields, "displayName") || "Command Administrator";

  if (role !== "COMMAND" || commandLevel !== "ADMINISTRATOR" || accountStatus !== "ACTIVE") {
    return {
      authorized: false,
      status: 403,
      error: "Forbidden: Only active Command Administrators may delete user accounts.",
    };
  }
  return { authorized: true, uid, displayName };
}

export async function handleDeleteUserAccount({ method, authorizationHeader, body, env }) {
  if (method !== "POST") {
    return { status: 405, body: { error: "Method not allowed." } };
  }

  const authHeader = String(authorizationHeader || "");
  if (!authHeader.startsWith("Bearer ")) {
    return { status: 401, body: { error: "Missing Bearer authorization token." } };
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken) {
    return { status: 401, body: { error: "Empty Bearer authorization token." } };
  }

  let parsedBody = {};
  try {
    parsedBody = typeof body === "string" ? JSON.parse(body || "{}") : body || {};
  } catch {
    return { status: 400, body: { error: "Invalid JSON request payload." } };
  }

  const targetUid = String(parsedBody.targetUid || "").trim();
  if (!targetUid) {
    return { status: 400, body: { error: "targetUid is required." } };
  }

  const apiKey = (await readEnv("FIREBASE_API_KEY", env)) || (await readEnv("VITE_FIREBASE_API_KEY", env));
  const serviceAccount = await parseServiceAccountCredentials(env);
  const projectId =
    serviceAccount?.projectId ||
    (await readEnv("FIREBASE_PROJECT_ID", env)) ||
    (await readEnv("VITE_FIREBASE_PROJECT_ID", env));

  const authResult = await verifyFirebaseAdministrator(idToken, apiKey, projectId);
  if (!authResult.authorized) {
    return { status: authResult.status, body: { error: authResult.error } };
  }

  if (targetUid === authResult.uid) {
    return { status: 400, body: { error: "Administrators cannot delete their own account." } };
  }

  if (!serviceAccount) {
    return {
      status: 503,
      body: {
        error:
          "Server Firebase Admin credentials are not configured. Set FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY) to enable automatic Firebase Auth account deletion.",
      },
    };
  }

  try {
    const adminToken = await getGoogleAdminAccessToken(serviceAccount);

    // Fetch target Firestore profile first to prevent deleting another Administrator
    const targetDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/users/${encodeURIComponent(targetUid)}`;
    const targetRes = await fetch(targetDocUrl, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    if (targetRes.ok) {
      const targetDoc = await targetRes.json();
      if (getFirestoreField(targetDoc?.fields, "commandLevel") === "ADMINISTRATOR") {
        return { status: 403, body: { error: "Authorization error: Cannot delete an Administrator account." } };
      }
    }

    // 1. Delete user from Firebase Auth
    const authDeleteRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:delete`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ localId: targetUid }),
      },
    );

    let authDeleted = authDeleteRes.ok;
    if (!authDeleteRes.ok) {
      const errBody = await authDeleteRes.json().catch(() => ({}));
      const msg = errBody?.error?.message || "";
      if (msg === "USER_NOT_FOUND") {
        authDeleted = true;
      } else {
        throw new Error(`Firebase Auth deletion failed (${authDeleteRes.status}): ${msg || "Unknown error"}`);
      }
    }

    // 2. Delete user Firestore document
    const firestoreDeleteRes = await fetch(targetDocUrl, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const firestoreDeleted = firestoreDeleteRes.ok || firestoreDeleteRes.status === 404;
    if (!firestoreDeleted) {
      const errText = await firestoreDeleteRes.text().catch(() => "");
      throw new Error(`Firestore document deletion failed (${firestoreDeleteRes.status}): ${errText}`);
    }

    // 3. Record immutable audit log
    const auditId = `aud_del_${targetUid}_${Date.now()}`;
    const nowIso = new Date().toISOString();
    await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/accountAuditLogs?documentId=${encodeURIComponent(auditId)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          fields: {
            id: { stringValue: auditId },
            targetUid: { stringValue: targetUid },
            action: { stringValue: "ACCOUNT_DELETED" },
            actorUid: { stringValue: authResult.uid },
            actorName: { stringValue: authResult.displayName },
            actorCommandLevel: { stringValue: "ADMINISTRATOR" },
            actorDesignation: { stringValue: "Command Administrator" },
            reason: { stringValue: "Account permanently deleted by Command Administrator" },
            createdAt: { timestampValue: nowIso },
          },
        }),
      },
    ).catch((err) => console.warn("Audit log write skipped:", err));

    return {
      status: 200,
      body: {
        deletedUid: targetUid,
        authDeleted,
        firestoreDeleted,
        auditId,
      },
    };
  } catch (err) {
    console.error("Delete user account failed:", err);
    return {
      status: 500,
      body: { error: err?.message || "Failed to delete user account." },
    };
  }
}
