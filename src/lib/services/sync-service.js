import { doc, getDoc, setDoc, updateDoc, serverTimestamp } from "firebase/firestore";
import { auth, db, isFirebaseConfigured } from "../firebase";
import { getLocalDb } from "../db/dexie-db";
import { NOTIFICATION_EVENTS, createNotificationIdempotent } from "./notification-service";
let isSyncing = false;
let activeFlushPromise = null;
let listenersInitialized = false;
const memoryOutbox = [];
/**
 * Enqueue a mutation into the local IndexedDB Outbox
 */
export async function enqueueOutboxItem(actionType, collection, docId, payload) {
    const localDb = getLocalDb();
    const item = {
        id: `outbox-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        actionType,
        collection,
        docId,
        payload,
        attempts: 0,
        createdAt: new Date().toISOString(),
    };
    let queuedInIndexedDb = false;
    if (localDb) {
        try {
            await localDb.outbox.put(item);
            queuedInIndexedDb = true;
        }
        catch (err) {
            console.warn("[SyncService] Failed to queue item to local outbox:", err);
        }
    }
    if (!queuedInIndexedDb) {
        memoryOutbox.push(item);
    }
    // Attempt immediate flush if currently online
    if (typeof navigator !== "undefined" && navigator.onLine) {
        void flushOutbox();
    }
    return item;
}
/**
 * Flush all queued outbox items to Cloud Firestore with strict Firestore rules parity
 */
export async function flushOutbox() {
    if (activeFlushPromise)
        return activeFlushPromise;
    activeFlushPromise = runFlushOutbox().finally(() => {
        activeFlushPromise = null;
    });
    return activeFlushPromise;
}

async function runFlushOutbox() {
    if (isSyncing)
        return { processed: 0, failed: 0, lastError: null };
    const localDb = getLocalDb();
    if (!isFirebaseConfigured || !db) {
        // Running in offline/preview mode without cloud credentials
        return { processed: 0, failed: 0, lastError: null };
    }
    if (typeof navigator !== "undefined" && !navigator.onLine) {
        // Explicitly offline
        return { processed: 0, failed: 0, lastError: null };
    }
    isSyncing = true;
    let processed = 0;
    let failed = 0;
    let lastError = null;
    try {
        const dbQueue = localDb ? await localDb.outbox.orderBy("createdAt").toArray() : [];
        const queue = [...dbQueue, ...memoryOutbox];
        for (const item of queue) {
            try {
                const docRef = doc(db, item.collection, item.docId);
                let commitPayload = { ...item.payload };
                if (item.actionType === "CREATE_INCIDENT") {
                    const currentUid = auth?.currentUser?.uid;
                    if (!currentUid) {
                        // Cannot sync to Firestore without authentication (required by security rules)
                        continue;
                    }
                    // Idempotency & stale-overwrite guard: if already in Firestore, reconcile local copy instead of overwriting.
                    // Note: Reading a non-existent incident by a Citizen throws permission-denied because resource is null in rules;
                    // ignore that read error and proceed to setDoc (create).
                    try {
                        const existingSnap = await getDoc(docRef);
                        if (existingSnap.exists()) {
                            const existingData = existingSnap.data();
                            const localInc = await localDb.incidents.get(item.docId);
                            if (localInc) {
                                await localDb.incidents.update(item.docId, {
                                    syncStatus: "SYNCED",
                                    status: existingData.status || localInc.status,
                                    assignedResponderId: existingData.assignedResponderId ?? localInc.assignedResponderId ?? null,
                                    assignedResponderIds: existingData.assignedResponderId ? [existingData.assignedResponderId] : (localInc.assignedResponderIds || []),
                                    syncError: null,
                                    updatedAt: new Date().toISOString(),
                                });
                            }
                            await localDb.outbox.delete(item.id);
                            processed++;
                            continue;
                        }
                    }
                    catch {
                        // Proceed to setDoc when document does not exist yet
                    }
                    // Strict whitelist & field length bounds matching firestore.rules isValidIncident()
                    const rawPlace = String(commitPayload.place || commitPayload.location?.addressLabel || "Vijayawada, NTR District, Andhra Pradesh").trim();
                    const rawCreatorName = commitPayload.creatorName ? String(commitPayload.creatorName) : (commitPayload.reporterNameSnapshot ? String(commitPayload.reporterNameSnapshot) : (auth.currentUser.displayName || null));
                    const rawCreatorPhone = commitPayload.creatorPhone ? String(commitPayload.creatorPhone) : (commitPayload.reporterContact ? String(commitPayload.reporterContact) : null);
                    commitPayload = {
                        id: String(item.docId).slice(0, 64),
                        type: String(commitPayload.type || commitPayload.category || "Medical").slice(0, 50),
                        place: (rawPlace || "Coordinates Unavailable").slice(0, 200),
                        description: commitPayload.description ? String(commitPayload.description).slice(0, 2000) : null,
                        status: "Waiting for connection",
                        priority: String(commitPayload.priority || commitPayload.severity || "High").slice(0, 30),
                        createdBy: currentUid,
                        creatorName: rawCreatorName ? rawCreatorName.slice(0, 100) : null,
                        creatorPhone: rawCreatorPhone ? rawCreatorPhone.slice(0, 30) : null,
                        assignedResponderId: commitPayload.assignedResponderId ? String(commitPayload.assignedResponderId).slice(0, 128) : (Array.isArray(commitPayload.assignedResponderIds) && commitPayload.assignedResponderIds.length > 0 ? String(commitPayload.assignedResponderIds[0]).slice(0, 128) : null),
                        notes: commitPayload.notes ? String(commitPayload.notes).slice(0, 2000) : null,
                        createdAt: serverTimestamp(),
                        updatedAt: serverTimestamp(),
                    };
                    try {
                        await setDoc(docRef, commitPayload);
                    }
                    catch (writeErr) {
                        const msg = writeErr instanceof Error ? writeErr.message : String(writeErr);
                        if (msg.includes("permission-denied") && typeof auth.currentUser?.getIdToken === "function") {
                            // Force-refresh ID token once in case email_verified claim was just updated
                            await auth.currentUser.getIdToken(true);
                            await setDoc(docRef, commitPayload);
                        }
                        else {
                            throw writeErr;
                        }
                    }
                }
                else if (item.actionType === "UPDATE_INCIDENT_STATUS") {
                    const updates = {
                        updatedAt: serverTimestamp(),
                    };
                    if (commitPayload.status)
                        updates.status = String(commitPayload.status);
                    if (commitPayload.notes !== undefined)
                        updates.notes = commitPayload.notes ? String(commitPayload.notes) : null;
                    commitPayload = updates;
                    await updateDoc(docRef, commitPayload);
                }
                else if (item.actionType === "CREATE_SAFE_ZONE" || item.actionType === "UPDATE_SAFE_ZONE") {
                    commitPayload = {
                        ...commitPayload,
                        updatedAt: serverTimestamp(),
                    };
                    await setDoc(docRef, commitPayload, { merge: true });
                }
                else if (item.actionType === "UPDATE_RESPONDER_AVAILABILITY") {
                    commitPayload = {
                        ...commitPayload,
                        updatedAt: serverTimestamp(),
                    };
                    await setDoc(docRef, commitPayload, { merge: true });
                }
                else {
                    await setDoc(docRef, commitPayload, { merge: true });
                }
                // Update corresponding local records if needed
                if (item.actionType === "CREATE_INCIDENT") {
                    const localInc = localDb ? await localDb.incidents.get(item.docId) : null;
                    if (localDb && localInc) {
                        await localDb.incidents.update(item.docId, {
                            syncStatus: "SYNCED",
                            status: "Waiting for connection",
                            syncError: null,
                            updatedAt: new Date().toISOString(),
                        });
                    }
                    const currentUid = auth?.currentUser?.uid;
                    if (currentUid) {
                        void createNotificationIdempotent({
                            recipientUid: currentUid,
                            eventType: NOTIFICATION_EVENTS.SOS_SYNCED,
                            title: `SOS ${item.docId} synced to Command`,
                            message: `Your SOS report ${item.docId} is now synchronized. Command Operations can receive and dispatch it.`,
                            incidentId: item.docId,
                            priority: "HIGH",
                            sourceActorUid: currentUid,
                            dedupKey: `SOS_SYNCED:${item.docId}`,
                            metadata: { status: "Waiting for connection" },
                        });
                    }
                }
                else if (item.actionType === "UPDATE_INCIDENT_STATUS") {
                    const localInc = localDb ? await localDb.incidents.get(item.docId) : null;
                    if (localDb && localInc) {
                        const updates = {
                            syncStatus: "SYNCED",
                            syncError: null,
                            updatedAt: new Date().toISOString(),
                        };
                        if (commitPayload.status)
                            updates.status = commitPayload.status;
                        await localDb.incidents.update(item.docId, updates);
                    }
                }
                // Remove from outbox upon successful cloud commit
                if (localDb) {
                    await localDb.outbox.delete(item.id).catch(() => {});
                }
                const memIdx = memoryOutbox.findIndex((m) => m.id === item.id);
                if (memIdx !== -1) {
                    memoryOutbox.splice(memIdx, 1);
                }
                processed++;
            }
            catch (err) {
                failed++;
                console.warn(`[SyncService] Failed to sync outbox item ${item.id}:`, err);
                const errMsg = err instanceof Error ? err.message : String(err);
                lastError = errMsg;
                if (localDb) {
                    await localDb.outbox.update(item.id, {
                        attempts: item.attempts + 1,
                        lastAttemptAt: new Date().toISOString(),
                        lastError: errMsg,
                    }).catch(() => {});
                }
                // Mark local incident as SYNC_FAILED with error details so UI informs the user honestly
                if (localDb && (item.actionType === "CREATE_INCIDENT" || item.actionType === "UPDATE_INCIDENT_STATUS")) {
                    const localInc = await localDb.incidents.get(item.docId);
                    if (localInc && localInc.syncStatus !== "SYNCED") {
                        await localDb.incidents.update(item.docId, {
                            syncStatus: "SYNC_FAILED",
                            syncError: errMsg,
                            updatedAt: new Date().toISOString(),
                        });
                    }
                }
                // If network offline error, halt batch until connection stabilizes
                if (errMsg.includes("offline") || errMsg.includes("unavailable") || errMsg.includes("network")) {
                    break;
                }
            }
        }
    }
    catch (err) {
        console.warn("[SyncService] Unexpected error processing outbox queue:", err);
    }
    finally {
        isSyncing = false;
    }
    return { processed, failed, lastError };
}
/**
 * Get the count of pending outbox items waiting for cloud sync
 */
export async function getPendingOutboxCount() {
    const localDb = getLocalDb();
    if (!localDb)
        return 0;
    try {
        return await localDb.outbox.count();
    }
    catch {
        return 0;
    }
}
/**
 * Initialize automatic background sync triggers (online event, focus)
 */
export function initAutoSync() {
    if (typeof window === "undefined")
        return () => { };
    if (listenersInitialized)
        return () => { };
    listenersInitialized = true;
    const handleOnline = () => {
        console.info("[SyncService] Network reconnected. Flushing offline outbox...");
        void flushOutbox();
    };
    const handleFocus = () => {
        void flushOutbox();
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("focus", handleFocus);
    // Initial flush on load
    void flushOutbox();
    return () => {
        listenersInitialized = false;
        window.removeEventListener("online", handleOnline);
        window.removeEventListener("focus", handleFocus);
    };
}
