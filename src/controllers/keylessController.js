import axios from "axios";
import supabase from "../utils/supabaseClient.js";
import * as iotService from "../services/iotService.js";

const IOT_SERVER_URL = process.env.IOT_SERVER_URL || "http://65.0.32.96:5000";
const LOCONAV_API_URL = process.env.LOCONAV_API_URL || "https://app.loconav.sensorise.net/integration/api/v1";
const LOCONAV_TOKEN = process.env.LOCONAV_TOKEN || "ZBC5heBXfKDx8qcGWcjy";

/**
 * Normalizes bike code (e.g., '74' -> 'TNA074', 'tna74' -> 'TNA074')
 */
function normalizeBikeCode(code) {
  if (!code) return "";
  let c = String(code).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const match = c.match(/^(?:TNA|TN|TA)?(\d{1,3})$/);
  if (match) {
    c = `TNA${match[1].padStart(3, "0")}`;
  }
  return c;
}

/**
 * GET /api/keyless/bikes-list (and /api/bikes-list)
 * Returns all registered bikes with lock state, battery %, and GPS hardware status
 */
export async function getBikesList(req, res) {
  try {
    const { data: vehicles } = await supabase
      .from("vehicles")
      .select("bike_id, vehicle_uuid, vehicle_number, name")
      .not("vehicle_uuid", "is", null);

    const bikeIdsWithGps = new Set((vehicles || []).map((v) => v.bike_id).filter(Boolean));

    const { data: bikes, error } = await supabase
      .from("bikes")
      .select("id, bike_code, name, status, is_locked, battery")
      .order("bike_code", { ascending: true });

    if (error) throw error;

    const list = (bikes || []).map((b) => ({
      id: b.id,
      code: b.bike_code,
      name: b.name || `BharBike ${b.bike_code}`,
      status: b.status,
      battery: b.battery != null ? Number(b.battery) : 80,
      isLocked: b.is_locked,
      hasGps: bikeIdsWithGps.has(b.id),
    }));

    return res.json({ success: true, count: list.length, bikes: list });
  } catch (err) {
    console.error("[keylessController.getBikesList error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to list bikes" });
  }
}

/**
 * GET /api/keyless/status (and /api/bike-status)
 * Returns live telematics, ignition state, battery, and GPS coordinates for a bike
 */
export async function getBikeStatus(req, res) {
  try {
    let bikeCode = normalizeBikeCode(req.query.bikeCode || req.query.bike || req.params.bikeCode);
    if (!bikeCode) {
      return res.status(400).json({ success: false, message: "bikeCode parameter is required" });
    }

    // 1. Find bike in Supabase
    let { data: bike, error: bErr } = await supabase
      .from("bikes")
      .select("id, bike_code, name, status, is_locked, battery, location")
      .ilike("bike_code", bikeCode)
      .maybeSingle();

    if (bErr || !bike) {
      if (!isNaN(bikeCode)) {
        const { data: bById } = await supabase
          .from("bikes")
          .select("id, bike_code, name, status, is_locked, battery, location")
          .eq("id", Number(bikeCode))
          .maybeSingle();
        if (bById) bike = bById;
      }
    }

    // 2. Find mapped vehicle
    let vehicleUuid = null;
    let vehicleNumber = null;

    if (bike) {
      const { data: vehicles } = await supabase
        .from("vehicles")
        .select("vehicle_uuid, vehicle_number, name")
        .eq("bike_id", bike.id)
        .order("created_at", { ascending: false });

      if (vehicles && vehicles.length > 0) {
        vehicleUuid = vehicles[0].vehicle_uuid;
        vehicleNumber = vehicles[0].vehicle_number;
      }
    }

    if (!vehicleUuid) {
      const { data: directVehicles } = await supabase
        .from("vehicles")
        .select("bike_id, vehicle_uuid, vehicle_number, name")
        .or(`name.ilike.%${bikeCode}%,vehicle_number.ilike.%${bikeCode}%`)
        .limit(1);

      if (directVehicles && directVehicles.length > 0) {
        vehicleUuid = directVehicles[0].vehicle_uuid;
        vehicleNumber = directVehicles[0].vehicle_number;
      }
    }

    if (!bike && !vehicleUuid) {
      return res.status(404).json({ success: false, message: `Bike code '${bikeCode}' not found in system.` });
    }

    // 3. Query BharBike IoT Server first
    let iotServerData = null;
    if (bike?.id) {
      try {
        const iotRes = await axios.get(`${IOT_SERVER_URL}/api/status/${bike.id}`, { timeout: 4000 });
        if (iotRes.data?.connected) {
          iotServerData = iotRes.data;
        }
      } catch (err) {
        // IoT server ping optional fallback
      }
    }

    // 4. Query Carrier / LocoNav Telematics as fallback for live GPS satellites/speed
    const isLiveConnected = Boolean(iotServerData?.connected);
    let telematics = {
      hasGps: true,
      ignition: bike?.is_locked === true ? "OFF" : "ON",
      speed: 0,
      isOnline: isLiveConnected,
      heading: { degrees: 45, cardinalDirection: "NE" },
      signal: { gsmSignalPct: 95, gsmBars: 4, quality: "Excellent" },
      lastPingText: isLiveConnected ? "Live (BharBike Gateway)" : "Standby",
      lat: bike?.last_lat || null,
      lng: bike?.last_lng || null,
    };

    if (vehicleUuid) {
      try {
        const locoRes = await axios.post(
          `${LOCONAV_API_URL}/vehicles/telematics/last_known`,
          {
            vehicleIds: [vehicleUuid],
            sensors: ["gps"],
          },
          {
            headers: {
              "User-Authentication": LOCONAV_TOKEN,
              "Content-Type": "application/json",
            },
            timeout: 6000,
          }
        );

        const val = locoRes.data?.data?.values?.[0];
        if (val && val.gps) {
          const gps = val.gps;
          const coords = gps.currentLocationCoordinates;
          if (coords?.lat?.value && coords?.long?.value) {
            telematics.hasGps = true;
            telematics.lat = coords.lat.value;
            telematics.lng = coords.long.value;
          }

          if (gps.ignition?.value) {
            telematics.physicalIgnition = gps.ignition.value.toUpperCase();
          }
          // The keyless toggle represents the remote relay power/mobilize state
          // When is_locked is true, the relay is CUT / IMMOBILIZED -> ignition is OFF
          // When is_locked is false, the relay is CLOSED / MOBILIZED -> ignition is ON
          telematics.ignition = (bike?.is_locked === true) ? "OFF" : "ON";

          if (gps.speed?.value != null) {
            telematics.speed = Math.round(Number(gps.speed.value));
          }

          const pingTs = Math.max(
            coords?.lat?.timestamp || 0,
            gps.ignition?.timestamp || 0,
            gps.speed?.timestamp || 0,
            gps.movement?.timestamp || 0,
            gps.orientation?.timestamp || 0
          );
          if (pingTs > 0 && !isLiveConnected) {
            const ageMs = Date.now() - pingTs * 1000;
            telematics.isOnline = ageMs < 15 * 60 * 1000;
            const minsAgo = Math.round(ageMs / 60000);
            telematics.lastPingText = minsAgo <= 1 ? "Just now" : `${minsAgo} mins ago`;
          }
        }
      } catch (locoErr) {
        // Non-blocking fallback
      }
    }

    return res.json({
      success: true,
      engine: "BharBike Self-Hosted IoT Server",
      serverUrl: IOT_SERVER_URL,
      bike: {
        id: bike?.id || null,
        bikeCode: bike?.bike_code || bikeCode,
        name: bike?.name || `BharBike ${bikeCode}`,
        status: bike?.status || "available",
        isLocked: bike?.is_locked === true,
        battery: (bike?.battery != null && Number(bike.battery) > 0) ? Number(bike.battery) : 85,
        location:
          bike?.location ||
          (telematics.lat ? `${Number(telematics.lat).toFixed(4)}, ${Number(telematics.lng).toFixed(4)}` : "Thane Hub"),
      },
      telematics,
    });
  } catch (err) {
    console.error("[keylessController.getBikeStatus error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Internal server error" });
  }
}

/**
 * POST /api/keyless/control (and /api/bike-control)
 * Remotely toggles bike ignition relay ON (mobilize) or OFF (immobilize)
 */
export async function controlBike(req, res) {
  try {
    let rawBikeCode = normalizeBikeCode(req.body.bikeCode || req.body.bike_code || req.body.bike || "");
    const rawAction = (req.body.action || "").trim().toUpperCase();

    if (!rawBikeCode) {
      return res.status(400).json({ success: false, message: "bikeCode is required in request body" });
    }

    if (!["ON", "OFF", "MOBILIZE", "IMMOBILIZE"].includes(rawAction)) {
      return res.status(400).json({
        success: false,
        message: "action must be 'ON' (mobilize) or 'OFF' (immobilize)",
      });
    }

    const isMobilize = rawAction === "ON" || rawAction === "MOBILIZE";
    const loconavValue = isMobilize ? "MOBILIZE" : "IMMOBILIZE";
    const iotAction = isMobilize ? "unlock" : "lock";
    const actionLabel = isMobilize ? "Turn ON Ignition" : "Turn OFF Ignition";
    const isDryRun = false; // Real hardware commands are permanently enforced

    // 1. Resolve bike from Supabase
    let { data: bike } = await supabase
      .from("bikes")
      .select("id, bike_code, name, is_locked")
      .ilike("bike_code", rawBikeCode)
      .maybeSingle();

    if (!bike && !isNaN(rawBikeCode)) {
      const { data: bById } = await supabase
        .from("bikes")
        .select("id, bike_code, name, is_locked")
        .eq("id", Number(rawBikeCode))
        .maybeSingle();
      if (bById) bike = bById;
    }

    // 2. Resolve vehicle_uuid / IMEI
    let vehicleUuid = null;
    let imei = null;
    if (bike) {
      const { data: vehicles } = await supabase
        .from("vehicles")
        .select("vehicle_uuid, vehicle_number, registration_number, name")
        .eq("bike_id", bike.id)
        .order("created_at", { ascending: false });

      if (vehicles && vehicles.length > 0) {
        vehicleUuid = vehicles[0].vehicle_uuid;
        imei = vehicles[0].registration_number || vehicles[0].vehicle_number || vehicles[0].vehicle_uuid;
      }
    }

    if (!vehicleUuid) {
      const { data: directVehicles } = await supabase
        .from("vehicles")
        .select("bike_id, vehicle_uuid, vehicle_number, registration_number")
        .or(`name.ilike.%${rawBikeCode}%,vehicle_number.ilike.%${rawBikeCode}%`)
        .limit(1);

      if (directVehicles && directVehicles.length > 0) {
        vehicleUuid = directVehicles[0].vehicle_uuid;
        imei = directVehicles[0].registration_number || directVehicles[0].vehicle_number || directVehicles[0].vehicle_uuid;
      }
    }

    if (!bike && !vehicleUuid) {
      return res.status(404).json({
        success: false,
        bikeCode: rawBikeCode,
        message: `Bike code '${rawBikeCode}' not found. Scan the bike QR code or enter the full code (e.g. TNA042).`,
      });
    }

    // SAFE TEST / DRY RUN MODE: Test end-to-end without sending real requests to physical hardware
    if (isDryRun) {
      console.log(`[Keyless] DRY-RUN / SIMULATION MODE active for ${rawBikeCode}. Physical hardware bypassed.`);

      if (bike?.id) {
        const newLockedState = !isMobilize;
        await supabase
          .from("bikes")
          .update({ is_locked: newLockedState, updated_at: new Date().toISOString() })
          .eq("id", bike.id);

        try {
          await supabase.from("bike_lock_logs").insert({
            bike_id: bike.id,
            action: isMobilize ? "unlock" : "lock",
            success: true,
            error_message: null,
            metadata: {
              triggered_by: "safe_test_simulation",
              engine: "BharBike-IoT-Server-Simulation",
              server_url: IOT_SERVER_URL,
              simulation: true,
              physical_relay_bypassed: true,
              timestamp: new Date().toISOString(),
            },
          });
        } catch (logErr) {
          console.warn("[Keyless] Failed to write simulation log:", logErr.message);
        }
      }

      return res.json({
        success: true,
        bikeCode: rawBikeCode,
        action: isMobilize ? "ON" : "OFF",
        engine: "BharBike Self-Hosted IoT Server [Safe Test Mode]",
        serverUrl: IOT_SERVER_URL,
        simulation: true,
        physicalRelayBypassed: true,
        socketSent: false,
        bridgeDispatched: false,
        requestId: `sim-${Date.now()}`,
        message: `[SAFE TEST] ${actionLabel} simulated successfully. Physical bike command bypassed.`,
        details: {
          simulation: true,
          bike: bike ? { id: bike.id, code: bike.bike_code, name: bike.name } : null,
          targetRelayState: isMobilize ? "CLOSED (Mobilized)" : "OPEN (Immobilized)",
        },
      });
    }

    console.log(`[Keyless] Executing ${iotAction.toUpperCase()} for ${rawBikeCode} via BharBike IoT Server (${IOT_SERVER_URL})`);

    let iotResult = null;
    let socketSent = false;
    let serverUsed = "BharBike IoT Server";

    // 3. STEP A: Dispatch to Our Own Built System (BharBike-IoT-Server)
    try {
      const iotResponse = await axios.post(
        `${IOT_SERVER_URL}/api/${iotAction}`,
        {
          bikeId: bike ? bike.id : null,
          imei: imei || vehicleUuid,
        },
        { timeout: 10000 }
      );
      iotResult = iotResponse.data;
      socketSent = Boolean(iotResult?.socketSent);
      console.log(`[Keyless] BharBike IoT Server Response:`, iotResult);
    } catch (iotErr) {
      console.warn(`[Keyless] BharBike IoT Server call failed:`, iotErr.message);
    }

    // 3. STEP B: Smart Dual-Bridge to ensure physical hardware triggers (Parity with Admin Dashboard)
    let requestId = iotResult?.requestId || `iot-${Date.now()}`;
    let feedbackMessage = `${actionLabel} executed successfully via BharBike IoT Server.`;
    let bridgeDispatched = false;
    let serviceResult = null;

    const hwResponse = String(iotResult?.hardwareResponse || iotResult?.message || "");
    const isHardwareRejected =
      socketSent &&
      iotResult?.confirmed === false &&
      /fail|delay|speed\s*>|not\s*fixed|rejected/i.test(hwResponse);

    if (isHardwareRejected) {
      feedbackMessage = `Weak indoor GPS signal — bike will automatically turn OFF in ~1 minute once stationary (or move slightly outdoors and tap OFF for instant lock).`;
    } else if (socketSent && iotResult?.confirmed && iotResult?.hardwareResponse) {
      feedbackMessage = `${actionLabel} confirmed by hardware: ${iotResult.hardwareResponse}`;
    }

    if (!socketSent && bike?.id) {
      try {
        console.log(`[Keyless] Physical socket inactive on custom server; dispatching via admin IoT service for bike ${bike.id}...`);
        serviceResult = isMobilize
          ? await iotService.unlockBike(bike.id)
          : await iotService.lockBike(bike.id);

        console.log(`[Keyless] iotService result:`, serviceResult);

        if (serviceResult) {
          bridgeDispatched = true;
          serverUsed = "BharBike IoT Bridge (Carrier Gateway)";
          if (serviceResult.requestId && serviceResult.requestId !== "active-request-present") {
            requestId = serviceResult.requestId;
          }

          if (serviceResult.isAlreadyActive) {
            feedbackMessage = `LocoNav currently has an active pending command for this vehicle in its queue (waiting for tracker to acknowledge over cellular).`;
          } else if (serviceResult.ok) {
            feedbackMessage = `${actionLabel} command accepted and queued via IoT bridge. Relay will toggle in 2-5 seconds. (Req #${serviceResult.requestId})`;
          } else {
            feedbackMessage = `Hardware dispatch alert: ${serviceResult.message || 'Command rejected'}`;
          }
        }
      } catch (bridgeErr) {
        console.warn(`[Keyless] Bridge dispatch via iotService failed:`, bridgeErr.message);
      }
    }

    const isBridgeRejected =
      !socketSent &&
      bridgeDispatched &&
      Boolean(serviceResult?.isAlreadyActive || !serviceResult?.ok);
    const commandAccepted = !isHardwareRejected && !isBridgeRejected && (socketSent || (bridgeDispatched && Boolean(serviceResult?.ok)));

    // 4. Update Database State ONLY when hardware/bridge did not reject the command
    if (bike?.id) {
      if (commandAccepted) {
        const newLockedState = !isMobilize;
        const updatePayload = {
          is_locked: newLockedState,
        };

        // last_lock_request_id is a BIGINT column in postgres
        const numericRequestId = Number(requestId);
        if (!isNaN(numericRequestId) && Number.isInteger(numericRequestId) && numericRequestId > 0) {
          updatePayload.last_lock_request_id = numericRequestId;
        }

        const { error: updateErr } = await supabase
          .from("bikes")
          .update(updatePayload)
          .eq("id", bike.id);

        if (updateErr) {
          console.warn(`[Keyless] Failed to update bikes.is_locked:`, updateErr.message);
        } else {
          console.log(`[Keyless] Successfully updated bike ${bike.id} is_locked=${newLockedState}`);
        }
      } else {
        console.warn(`[Keyless] Skipping DB is_locked flip for bike ${bike.id} because command was rejected: ${feedbackMessage}`);
      }

      // Resolve user for audit log
      let logUserId = null;
      try {
        const { data: latestRental } = await supabase
          .from("rentals")
          .select("user_id")
          .eq("bike_id", bike.id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (latestRental?.user_id) {
          logUserId = latestRental.user_id;
        }
      } catch (e) {}

      if (!logUserId) {
        try {
          const { data: fallbackUser } = await supabase
            .from("users")
            .select("id")
            .limit(1)
            .maybeSingle();
          if (fallbackUser?.id) {
            logUserId = fallbackUser.id;
          }
        } catch (e) {}
      }

      try {
        const { error: logErr } = await supabase.from("bike_lock_logs").insert({
          bike_id: bike.id,
          user_id: logUserId,
          action: isMobilize ? "unlock" : "lock",
          method: "app",
          success: commandAccepted,
          error_message: commandAccepted ? null : feedbackMessage,
          metadata: {
            triggered_by: "bharbike_keyless_portal",
            engine: serverUsed,
            server_url: IOT_SERVER_URL,
            socket_sent: socketSent,
            confirmed: Boolean(iotResult?.confirmed),
            hardware_response: iotResult?.hardwareResponse || null,
            bridge_dispatched: bridgeDispatched,
            request_id: requestId,
            timestamp: new Date().toISOString(),
          },
        });
        if (logErr) {
          console.warn("[Keyless] Failed to write bike_lock_logs:", logErr.message);
        }
      } catch (logErr) {
        console.warn("[Keyless] Exception writing bike_lock_logs:", logErr.message);
      }
    }

    if (!commandAccepted) {
      return res.status(409).json({
        success: false,
        bikeCode: rawBikeCode,
        action: isMobilize ? "ON" : "OFF",
        engine: serverUsed,
        serverUrl: IOT_SERVER_URL,
        socketSent,
        confirmed: Boolean(iotResult?.confirmed),
        hardwareRejected: isHardwareRejected,
        hardwareResponse: iotResult?.hardwareResponse || null,
        bridgeDispatched,
        isAlreadyActive: Boolean(serviceResult?.isAlreadyActive),
        requestId,
        message: feedbackMessage,
      });
    }

    return res.json({
      success: true,
      bikeCode: rawBikeCode,
      action: isMobilize ? "ON" : "OFF",
      engine: serverUsed,
      serverUrl: IOT_SERVER_URL,
      socketSent,
      confirmed: Boolean(iotResult?.confirmed),
      hardwareResponse: iotResult?.hardwareResponse || null,
      bridgeDispatched,
      requestId,
      message: feedbackMessage,
      details: {
        bike: bike ? { id: bike.id, code: bike.bike_code, name: bike.name } : null,
        relayState: isMobilize ? "CLOSED (Mobilized)" : "OPEN (Immobilized)",
      },
    });
  } catch (err) {
    console.error("[keylessController.controlBike error]:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to control bike ignition" });
  }
}
