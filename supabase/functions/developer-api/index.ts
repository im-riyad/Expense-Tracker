import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const DEVELOPER_USER_ID = Deno.env.get("DEVELOPER_USER_ID") || "";
const APP_ORIGIN = "https://im-riyad.github.io";

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const corsHeaders = {
  "Access-Control-Allow-Origin": APP_ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin"
};

const STATUSES = ["new", "reviewing", "planned", "resolved", "closed"] as const;
const PRIORITIES = ["low", "normal", "high", "urgent"] as const;
const CATEGORIES = ["suggestion", "bug"] as const;

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

async function authenticate(request: Request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;

  const { data, error } = await admin.auth.getUser(match[1]);
  if (error || !data.user || !data.user.email_confirmed_at) return null;
  return data.user;
}

function validId(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get("Origin");
  if (origin && origin !== APP_ORIGIN && origin !== "http://localhost:5500") {
    return json(403, { ok: false, error: "Origin not allowed." });
  }

  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return json(405, { ok: false, error: "Method not allowed." });
  }
  if (!DEVELOPER_USER_ID) {
    return json(503, { ok: false, error: "Developer authorization is not configured." });
  }

  try {
    const user = await authenticate(request);
    if (!user) return json(401, { ok: false, error: "A verified sign-in is required." });
    if (user.id !== DEVELOPER_USER_ID) {
      return json(403, { ok: false, error: "Developer access is required." });
    }

    const body = await request.json().catch(() => ({}));
    const action = body?.action;

    if (action === "check") {
      return json(200, { ok: true, isDeveloper: true });
    }

    if (action === "dashboard_overview") {
      const metric = async (name: string, load: () => Promise<number | null>) => {
        try {
          return { name, value: await load(), error: null };
        } catch (error) {
          const details: Record<string, unknown> = {};
          if (error && typeof error === "object") {
            const source = error as Record<string, unknown>;
            details.constructor = (error as { constructor?: { name?: string } }).constructor?.name ?? "unknown";
            details.stringified = String(error);
            details.ownProperties = Object.getOwnPropertyNames(error);
            for (const key of ["name", "code", "status", "message", "details", "hint", "stack"]) {
              const value = source[key];
              if (value !== undefined && value !== null && value !== "") {
                details[key] = typeof value === "string" ? value : JSON.stringify(value);
              }
            }
            const prototype = Object.getPrototypeOf(error);
            if (prototype) {
              details.prototypeProperties = Object.getOwnPropertyNames(prototype);
            }
            if (Object.keys(details).length <= 3) {
              try {
                details.json = JSON.stringify(error, Object.getOwnPropertyNames(error));
              } catch {
                details.json = "Could not serialize error object";
              }
            }
          } else {
            details.message = String(error);
          }
          console.error("Dashboard metric failed:", name, JSON.stringify(details));
          return { name, value: null, error: details };
        }
      };

      const results = await Promise.all([
        metric("registeredUsers", async () => {
          const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1 });
          if (error) throw error;
          return data?.total ?? null;
        }),
        metric("totalFeedback", async () => {
          const { count, error } = await admin.from("user_feedback").select("id", { count: "exact", head: true });
          if (error) throw error;
          return count ?? 0;
        }),
        metric("newFeedback", async () => {
          const { count, error } = await admin.from("user_feedback").select("id", { count: "exact", head: true }).eq("status", "new");
          if (error) throw error;
          return count ?? 0;
        }),
        metric("bugReports", async () => {
          const { count, error } = await admin.from("user_feedback").select("id", { count: "exact", head: true }).eq("category", "bug");
          if (error) throw error;
          return count ?? 0;
        }),
        metric("encryptedRecords", async () => {
          const { count, error } = await admin
            .from("encrypted_records")
            .select("record_id", { count: "exact" })
            .limit(1);
          if (error) {
            console.error("Encrypted record count query response:", JSON.stringify({
              name: error.name,
              code: error.code,
              message: error.message,
              details: error.details,
              hint: error.hint,
              status: error.status,
              statusText: error.statusText
            }));
            throw error;
          }
          return count ?? 0;
        })
      ]);

      const metrics: Record<string, number | null> = {};
      const warnings: Array<{ metric: string; error: Record<string, unknown> }> = [];
      for (const result of results) {
        metrics[result.name] = result.value;
        if (result.error) warnings.push({ metric: result.name, error: result.error });
      }

      return json(200, { ok: true, metrics, warnings });
    }

    if (action === "cloud_storage_metrics") {
      const { data, error } = await admin.rpc("developer_cloud_storage_metrics");
      if (error) throw error;
      const metrics = Array.isArray(data) ? data[0] : data;
      if (!metrics) throw new Error("Cloud storage metrics were not returned.");
      return json(200, {
        ok: true,
        metrics: {
          databaseSizeBytes: Number(metrics.database_size_bytes ?? 0),
          encryptedRecordsSizeBytes: Number(metrics.encrypted_records_size_bytes ?? 0),
          storageObjectsCount: Number(metrics.storage_objects_count ?? 0),
          storageObjectsSizeBytes: Number(metrics.storage_objects_size_bytes ?? 0)
        },
        measuredAt: new Date().toISOString()
      });
    }

    if (action === "cloud_disk_metrics") {
      const { data, error } = await admin.rpc("developer_cloud_disk_metrics");
      if (error) {
        console.error("Cloud disk metrics query failed:", error.message);
        return json(200, { ok: true, available: false, reason: "Database disk metrics are unavailable. Check the cloud disk metrics migration and permissions." });
      }
      const metrics = Array.isArray(data) ? data[0] : data;
      if (!metrics) return json(200, { ok: true, available: false, reason: "Database disk metrics were not returned." });
      return json(200, {
        ok: true,
        available: true,
        metrics: {
          databaseSizeBytes: Number(metrics.database_size_bytes ?? 0),
          walSizeBytes: Number(metrics.wal_size_bytes ?? 0),
          estimatedUsedBytes: Number(metrics.estimated_used_bytes ?? 0)
        },
        measuredAt: new Date().toISOString()
      });
    }

    if (action === "monitoring_data") {
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const since7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const [last24h, last7d, runtime, rejection, sync, serviceWorker, recent] = await Promise.all([
        admin.from("app_monitoring_events").select("id", { count: "exact", head: true }).gte("created_at", since24h),
        admin.from("app_monitoring_events").select("id", { count: "exact", head: true }).gte("created_at", since7d),
        admin.from("app_monitoring_events").select("id", { count: "exact", head: true }).eq("event_type", "runtime_error"),
        admin.from("app_monitoring_events").select("id", { count: "exact", head: true }).eq("event_type", "unhandled_rejection"),
        admin.from("app_monitoring_events").select("id", { count: "exact", head: true }).eq("event_type", "sync_failure"),
        admin.from("app_monitoring_events").select("id", { count: "exact", head: true }).eq("event_type", "service_worker_failure"),
        admin.from("app_monitoring_events")
          .select("event_type, app_version, browser_family, device_type, error_name, created_at")
          .order("created_at", { ascending: false })
          .limit(100)
      ]);
      for (const result of [last24h, last7d, runtime, rejection, sync, serviceWorker, recent]) {
        if (result.error) throw result.error;
      }
      return json(200, {
        ok: true,
        metrics: {
          last24h: last24h.count ?? 0,
          last7d: last7d.count ?? 0,
          runtimeErrors: runtime.count ?? 0,
          unhandledRejections: rejection.count ?? 0,
          syncFailures: sync.count ?? 0,
          serviceWorkerFailures: serviceWorker.count ?? 0
        },
        events: recent.data ?? []
      });
    }

    if (action === "security_overview") {
      const now = Date.now();
      const since24h = new Date(now - 86400000).toISOString();
      const since7d = new Date(now - 7 * 86400000).toISOString();
      const since30d = new Date(now - 30 * 86400000).toISOString();
      const [recovery24h, recovery7d, recoveryUsed7d, recoveryRecent, deletions, limits, securityEvents] = await Promise.all([
        admin.from("recovery_authorizations").select("id", { count: "exact", head: true }).gte("created_at", since24h),
        admin.from("recovery_authorizations").select("id", { count: "exact", head: true }).gte("created_at", since7d),
        admin.from("recovery_authorizations").select("id", { count: "exact", head: true }).not("used_at", "is", null).gte("used_at", since7d),
        admin.from("recovery_authorizations").select("created_at, expires_at, used_at").gte("created_at", since30d).order("created_at", { ascending: false }).limit(100),
        admin.from("account_deletion_tombstones").select("status, created_at, completed_at").gte("created_at", since30d).order("created_at", { ascending: false }).limit(100),
        admin.from("recovery_request_limits").select("request_count, last_requested_at").gte("last_requested_at", since24h).limit(1000),
        admin.from("security_events").select("user_id, event_type, event_source, created_at").gte("created_at", since30d).order("created_at", { ascending: false }).limit(5000)
      ]);
      for (const result of [recovery24h, recovery7d, recoveryUsed7d, recoveryRecent, deletions, limits, securityEvents]) {
        if (result.error) throw result.error;
      }
      const recoveryRows = recoveryRecent.data || [];
      const deletionRows = deletions.data || [];
      const securityRows = securityEvents.data || [];
      const count = (type, since) => securityRows.filter(item => item.event_type === type && item.created_at >= since).length;
      const failedSignIns24h = count("cloud_sign_in_failed", since24h);
      const failedPins24h = count("pin_failed", since24h);
      const biometricFailures24h = count("biometric_failed", since24h);
      const biometricSuccesses24h = count("biometric_succeeded", since24h);
      const resetRequests30d = count("password_reset_requested", since30d);
      const resetCompletions30d = count("password_reset_completed", since30d);
      const passwordChanges30d = count("cloud_password_changed", since30d);
      const lockouts30d = count("pin_lockout_started", since30d);
      const failedByAccount = new Map();
      for (const item of securityRows.filter(item => item.event_type === "cloud_sign_in_failed" && item.created_at >= since24h)) {
        failedByAccount.set(item.user_id, (failedByAccount.get(item.user_id) || 0) + 1);
      }
      const repeatedSignInFailures = [...failedByAccount.values()].filter(value => value >= 5).length;
      const pendingDeletions = deletionRows.filter(item => item.status === "pending").length;
      const completedDeletions30d = deletionRows.filter(item => item.status === "completed").length;
      const rateLimitedAccounts = (limits.data || []).filter(item => Number(item.request_count) >= 3).length;
      const events = [];
      for (const item of recoveryRows) {
        const expired = new Date(item.expires_at).getTime() < now;
        events.push({
          type: item.used_at ? "recovery_completed" : (expired ? "recovery_expired" : "recovery_requested"),
          created_at: item.used_at || item.created_at,
          outcome: item.used_at ? "Completed" : (expired ? "Expired unused" : "Awaiting redemption or expiry"),
          severity: "normal"
        });
      }
      for (const item of deletionRows) {
        events.push({
          type: item.status === "completed" ? "account_deletion_completed" : "account_deletion_pending",
          created_at: item.completed_at || item.created_at,
          outcome: item.status === "completed" ? "Completed" : "Pending",
          severity: "normal"
        });
      }
      const eventLabels: Record<string, string> = {
        cloud_sign_in_failed: "Cloud sign-in failed",
        cloud_sign_in_succeeded: "Cloud sign-in succeeded",
        password_reset_requested: "Password reset requested",
        password_reset_completed: "Password reset completed",
        cloud_password_changed: "Cloud password changed",
        pin_failed: "Device PIN failed",
        pin_lockout_started: "Device PIN lockout started",
        pin_unlocked: "Device PIN unlocked",
        pin_reset_completed: "Device PIN reset completed",
        biometric_failed: "Biometric authentication failed",
        biometric_succeeded: "Biometric authentication succeeded"
      };
      for (const item of securityRows) {
        events.push({
          type: item.event_type,
          label: eventLabels[item.event_type] || "Security event",
          created_at: item.created_at,
          outcome: item.event_type.endsWith("_failed") ? "Failed" : "Recorded",
          severity: item.event_type.endsWith("_failed") || item.event_type === "pin_lockout_started" ? "warning" : "normal"
        });
      }
      events.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      return json(200, {
        ok: true,
        metrics: {
          recoveryRequests24h: recovery24h.count ?? 0,
          recoveryRequests7d: recovery7d.count ?? 0,
          recoveryCompleted7d: recoveryUsed7d.count ?? 0,
          pendingAccountDeletions: pendingDeletions,
          completedAccountDeletions30d: completedDeletions30d,
          rateLimitedAccounts24h: rateLimitedAccounts,
          failedSignIns24h,
          repeatedSignInFailures24h: repeatedSignInFailures,
          passwordResetRequests30d: resetRequests30d,
          passwordResetCompletions30d: resetCompletions30d,
          passwordChanges30d,
          pinFailures24h: failedPins24h,
          pinLockouts30d: lockouts30d,
          biometricFailures24h,
          biometricSuccesses24h,
          securityEvents30d: securityRows.length
        },
        events: events.slice(0, 150),
        measuredAt: new Date().toISOString()
      });
    }

    if (action === "user_account_analytics") {
      const now = Date.now();
      const since30d = new Date(now - 30 * 24 * 60 * 60 * 1000);
      const since7d = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
      const since30dIso = since30d.toISOString();
      const [analyticsResult, deletionResult] = await Promise.all([
        admin.from("app_analytics_events")
          .select("user_id, event_type, feature_key, browser_family, device_type, created_at")
          .gte("created_at", since30dIso)
          .order("created_at", { ascending: false })
          .limit(10000),
        admin.from("account_deletion_tombstones")
          .select("created_at", { count: "exact", head: true })
          .gte("created_at", since30dIso)
      ]);
      if (analyticsResult.error) throw analyticsResult.error;
      if (deletionResult.error) throw deletionResult.error;
      const events = analyticsResult.data || [];
      const sessions = events.filter(item => item.event_type === "app_session");
      const features = events.filter(item => item.event_type === "feature_used");
      const uniqueCount = rows => new Set(rows.map(item => item.user_id)).size;
      const daily = new Map();
      for (let offset = 29; offset >= 0; offset--) {
        const date = new Date(now - offset * 86400000).toISOString().slice(0, 10);
        daily.set(date, { registrations: 0, sessions: 0 });
      }
      let page = 1;
      let totalUsers = 0;
      let moreUsers = true;
      while (moreUsers && page <= 100) {
        const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        if (error) throw error;
        const users = data?.users || [];
        if (page === 1) totalUsers = data?.total ?? users.length;
        for (const account of users) {
          const slot = daily.get(account.created_at?.slice(0, 10));
          if (slot) slot.registrations++;
        }
        moreUsers = users.length === 1000;
        page++;
      }
      for (const event of sessions) {
        const slot = daily.get(event.created_at?.slice(0, 10));
        if (slot) slot.sessions++;
      }
      const countBy = (rows, key) => {
        const counts = new Map();
        for (const row of rows) {
          const value = String(row[key] || "unknown");
          counts.set(value, (counts.get(value) || 0) + 1);
        }
        return [...counts.entries()].map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count);
      };
      return json(200, {
        ok: true,
        metrics: {
          registeredUsers: totalUsers,
          activeAccounts7d: uniqueCount(sessions.filter(item => item.created_at >= since7d)),
          activeAccounts30d: uniqueCount(sessions),
          sessions30d: sessions.length,
          featureEvents30d: features.length,
          deletedAccounts30d: deletionResult.count ?? 0
        },
        registrationsByDay: [...daily.entries()].map(([date, values]) => ({ date, count: values.registrations })),
        sessionsByDay: [...daily.entries()].map(([date, values]) => ({ date, count: values.sessions })),
        browsers: countBy(sessions, "browser_family"),
        devices: countBy(sessions, "device_type"),
        features: countBy(features, "feature_key")
      });
    }

    if (action === "feedback_list") {
      const requestedLimit = Number(body.limit);
      const requestedOffset = Number(body.offset);
      const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50;
      const offset = Number.isInteger(requestedOffset) ? Math.max(requestedOffset, 0) : 0;

      let query = admin
        .from("user_feedback")
        .select("id, category, message, created_at, status, priority, updated_at", { count: "exact" })
        .order("created_at", { ascending: false })
        .range(offset, offset + limit - 1);

      if (typeof body.status === "string" && STATUSES.includes(body.status)) {
        query = query.eq("status", body.status);
      }
      if (typeof body.category === "string" && CATEGORIES.includes(body.category)) {
        query = query.eq("category", body.category);
      }

      const { data, error, count } = await query;
      if (error) throw error;
      return json(200, { ok: true, items: data || [], total: count || 0, limit, offset });
    }

    if (action === "feedback_get") {
      if (!validId(body.feedbackId)) {
        return json(400, { ok: false, error: "A valid feedback ID is required." });
      }

      const [feedbackResult, notesResult, eventsResult] = await Promise.all([
        admin.from("user_feedback")
          .select("id, category, message, created_at, status, priority, updated_at")
          .eq("id", body.feedbackId)
          .maybeSingle(),
        admin.from("user_feedback_notes")
          .select("id, note, created_at")
          .eq("feedback_id", body.feedbackId)
          .order("created_at", { ascending: false }),
        admin.from("user_feedback_events")
          .select("id, event_type, old_value, new_value, created_at")
          .eq("feedback_id", body.feedbackId)
          .order("created_at", { ascending: false })
      ]);

      if (feedbackResult.error) throw feedbackResult.error;
      if (notesResult.error) throw notesResult.error;
      if (eventsResult.error) throw eventsResult.error;
      if (!feedbackResult.data) return json(404, { ok: false, error: "Feedback not found." });

      return json(200, {
        ok: true,
        feedback: feedbackResult.data,
        notes: notesResult.data || [],
        events: eventsResult.data || []
      });
    }

    if (action === "feedback_update") {
      if (!validId(body.feedbackId)) {
        return json(400, { ok: false, error: "A valid feedback ID is required." });
      }

      const changes: Record<string, string> = {};
      if (body.status !== undefined) {
        if (!STATUSES.includes(body.status)) {
          return json(400, { ok: false, error: "Invalid feedback status." });
        }
        changes.status = body.status;
      }
      if (body.priority !== undefined) {
        if (!PRIORITIES.includes(body.priority)) {
          return json(400, { ok: false, error: "Invalid feedback priority." });
        }
        changes.priority = body.priority;
      }
      if (Object.keys(changes).length === 0) {
        return json(400, { ok: false, error: "No valid feedback changes were supplied." });
      }

      const { data: existing, error: readError } = await admin
        .from("user_feedback")
        .select("id, status, priority")
        .eq("id", body.feedbackId)
        .maybeSingle();
      if (readError) throw readError;
      if (!existing) return json(404, { ok: false, error: "Feedback not found." });

      const updates: Record<string, string> = { ...changes, updated_at: new Date().toISOString() };
      const { data: updated, error: updateError } = await admin
        .from("user_feedback")
        .update(updates)
        .eq("id", body.feedbackId)
        .select("id, category, message, created_at, status, priority, updated_at")
        .single();
      if (updateError) throw updateError;

      const auditRows = Object.entries(changes)
        .filter(([field, value]) => existing[field] !== value)
        .map(([field, value]) => ({
          feedback_id: body.feedbackId,
          developer_user_id: user.id,
          event_type: field === "status" ? "status_changed" : "priority_changed",
          old_value: existing[field],
          new_value: value
        }));

      if (auditRows.length) {
        const { error: auditError } = await admin.from("user_feedback_events").insert(auditRows);
        if (auditError) throw auditError;
      }
      return json(200, { ok: true, feedback: updated });
    }

    if (action === "feedback_add_note") {
      if (!validId(body.feedbackId)) {
        return json(400, { ok: false, error: "A valid feedback ID is required." });
      }
      if (typeof body.note !== "string" || !body.note.trim() || body.note.trim().length > 4000) {
        return json(400, { ok: false, error: "Notes must contain 1–4000 characters." });
      }

      const { data: exists, error: existsError } = await admin
        .from("user_feedback")
        .select("id")
        .eq("id", body.feedbackId)
        .maybeSingle();
      if (existsError) throw existsError;
      if (!exists) return json(404, { ok: false, error: "Feedback not found." });

      const { data: note, error: noteError } = await admin
        .from("user_feedback_notes")
        .insert({
          feedback_id: body.feedbackId,
          developer_user_id: user.id,
          note: body.note.trim()
        })
        .select("id, note, created_at")
        .single();
      if (noteError) throw noteError;

      const { error: eventError } = await admin.from("user_feedback_events").insert({
        feedback_id: body.feedbackId,
        developer_user_id: user.id,
        event_type: "note_added",
        new_value: "Private developer note added"
      });
      if (eventError) throw eventError;

      return json(200, { ok: true, note });
    }


    if (["development_list", "development_save", "development_delete"].includes(action)) {
      const configs = {
        roadmap: { table: "developer_roadmap_items", fields: ["title","description","status","priority","category","target_version","sort_order"], required: ["title"], enums: { status: ["planned","in_progress","blocked","completed","cancelled"], priority: ["low","normal","high","urgent"], category: ["feature","improvement","maintenance","security","infrastructure","documentation"] }, max: { title:180, description:8000, target_version:40 }, order: [["sort_order",true],["created_at",false]] },
        issue: { table: "developer_issues", fields: ["title","description","status","severity","priority","component","environment","app_version","reproduction_steps","expected_result","actual_result","assignee","resolution","source_feedback_id"], required: ["title"], enums: { status: ["open","investigating","fixed","wont_fix"], severity: ["low","normal","high","critical"], priority: ["low","normal","high","urgent"] }, max: { title:180, description:8000, component:100, environment:160, app_version:40, reproduction_steps:8000, expected_result:4000, actual_result:4000, assignee:120, resolution:8000 }, order: [["created_at",false]] },
        release: { table: "developer_releases", fields: ["version","title","summary","status"], required: ["version","title"], enums: { status: ["draft","published"] }, max: { version:40, title:180, summary:12000 }, order: [["released_at",false],["created_at",false]] },
        note: { table: "developer_notes", fields: ["title","body","note_type","pinned"], required: ["title","body"], enums: { note_type: ["general","technical","decision","todo"] }, max: { title:180, body:12000 }, order: [["pinned",false],["updated_at",false]] }
      } as const;
      const kind = body.kind as keyof typeof configs;
      if (!Object.prototype.hasOwnProperty.call(configs, kind)) return json(400, { ok:false, error:"Invalid development record type." });
      const config = configs[kind];

      if (action === "development_list") {
        let query = admin.from(config.table).select("*");
        for (const [column, ascending] of config.order) query = query.order(column, { ascending, nullsFirst:false });
        const { data, error } = await query.limit(500);
        if (error) throw error;
        return json(200, { ok:true, items:data || [] });
      }

      if (action === "development_delete") {
        if (!validId(body.id)) return json(400, { ok:false, error:"A valid record ID is required." });
        const { data, error } = await admin.from(config.table).delete().eq("id", body.id).select("id").maybeSingle();
        if (error) throw error;
        if (!data) return json(404, { ok:false, error:"Record not found." });
        return json(200, { ok:true });
      }

      if (!body.item || typeof body.item !== "object" || Array.isArray(body.item)) return json(400, { ok:false, error:"A record payload is required." });
      const input = body.item as Record<string, unknown>;
      const values: Record<string, unknown> = {};
      for (const field of config.fields) if (input[field] !== undefined) values[field] = input[field];
      for (const field of config.required) {
        if (typeof values[field] !== "string" || !(values[field] as string).trim()) return json(400, { ok:false, error:field + " is required." });
      }
      for (const [field, maxLength] of Object.entries(config.max)) {
        if (values[field] !== undefined && (typeof values[field] !== "string" || (values[field] as string).length > maxLength)) return json(400, { ok:false, error:field + " is too long or invalid." });
        if (typeof values[field] === "string") values[field] = (values[field] as string).trim();
      }
      for (const [field, allowed] of Object.entries(config.enums)) {
        if (values[field] !== undefined && !allowed.includes(values[field] as never)) return json(400, { ok:false, error:"Invalid " + field + " value." });
      }
      if (kind === "issue") {
        if (values.source_feedback_id !== undefined && values.source_feedback_id !== null && values.source_feedback_id !== "") {
          const feedbackId = Number(values.source_feedback_id);
          if (!validId(feedbackId)) return json(400, { ok:false, error:"Source feedback ID must be a positive number." });
          values.source_feedback_id = feedbackId;
        } else values.source_feedback_id = null;
      }
      if (kind === "roadmap" && values.sort_order !== undefined) {
        const order = Number(values.sort_order);
        if (!Number.isInteger(order)) return json(400, { ok:false, error:"Sort order must be a whole number." });
        values.sort_order = order;
      }
      if (kind === "note" && values.pinned !== undefined && typeof values.pinned !== "boolean") return json(400, { ok:false, error:"Pinned must be true or false." });

      const now = new Date().toISOString();
      values.updated_at = now;
      if (kind === "roadmap" && values.status !== undefined) values.completed_at = values.status === "completed" ? now : null;
      if (kind === "issue" && values.status !== undefined) values.resolved_at = ["fixed","wont_fix"].includes(values.status as string) ? now : null;
      if (kind === "release" && values.status !== undefined) values.released_at = values.status === "published" ? now : null;

      let saved;
      if (body.id !== undefined && body.id !== null && body.id !== "") {
        const id = Number(body.id);
        if (!validId(id)) return json(400, { ok:false, error:"A valid record ID is required." });
        const { data, error } = await admin.from(config.table).update(values).eq("id", id).select("*").maybeSingle();
        if (error) throw error;
        if (!data) return json(404, { ok:false, error:"Record not found." });
        saved = data;
      } else {
        const { data, error } = await admin.from(config.table).insert(values).select("*").single();
        if (error) throw error;
        saved = data;
      }
      return json(200, { ok:true, item:saved });
    }

    return json(400, { ok: false, error: "Unsupported developer request." });
  } catch (error) {
    console.error("Developer API request failed:", error);
    return json(500, { ok: false, error: "The developer request could not be completed." });
  }
});
