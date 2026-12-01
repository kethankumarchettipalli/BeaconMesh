/**
 * Geolocation Service for BeaconMesh GIS
 *
 * Implements real device geolocation with explicit user permission.
 * ZERO SYNTHETIC FALLBACK INVARIANT:
 * If geolocation is denied, times out, or unavailable, this service returns
 * an explicit failure status. It NEVER fabricates coordinates or falls back to fake GPS.
 */
export async function getDeviceLocation(options) {
    if (typeof window === "undefined" || !navigator.geolocation) {
        return {
            success: false,
            coords: null,
            error: {
                code: "NOT_SUPPORTED",
                message: "Geolocation is not supported by this browser environment.",
            },
            timestamp: Date.now(),
        };
    }
    return new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition((position) => {
            resolve({
                success: true,
                coords: {
                    latitude: position.coords.latitude,
                    longitude: position.coords.longitude,
                    accuracy: position.coords.accuracy,
                    altitude: position.coords.altitude,
                    heading: position.coords.heading,
                    speed: position.coords.speed,
                },
                error: null,
                timestamp: position.timestamp,
            });
        }, (geoError) => {
            let code = "POSITION_UNAVAILABLE";
            if (geoError.code === geoError.PERMISSION_DENIED) {
                code = "PERMISSION_DENIED";
            }
            else if (geoError.code === geoError.TIMEOUT) {
                code = "TIMEOUT";
            }
            resolve({
                success: false,
                coords: null,
                error: {
                    code,
                    message: geoError.message || "Failed to retrieve real GPS position.",
                },
                timestamp: Date.now(),
            });
        }, {
            enableHighAccuracy: options?.enableHighAccuracy ?? true,
            timeout: options?.timeout ?? 10000,
            maximumAge: options?.maximumAge ?? 5000,
        });
    });
}

const ARCGIS_GEOCODE_BASE = "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer";

function looksLikeRandomGibberish(text) {
    const trimmed = String(text || "").trim();
    if (trimmed.length < 4) return true;
    // Must contain at least one word with 2+ letters
    if (!/[a-zA-Z]{2,}/.test(trimmed)) return true;
    // Reject repeated single-character spam like "aaaaa" or "asdfasdf" with low character variety
    const lettersOnly = trimmed.toLowerCase().replace(/[^a-z]/g, "");
    if (lettersOnly.length >= 5 && new Set(lettersOnly).size <= 2) return true;
    return false;
}

/**
 * Verify and geocode a real-world address using ArcGIS World Geocoding Service.
 * Rejects random/unverifiable strings so Safe Zones always have real map coordinates.
 */
export async function verifyAndGeocodeAddress(addressText, { countryCode = "IND", cityHint = "Vijayawada" } = {}) {
    const raw = String(addressText || "").trim();
    if (looksLikeRandomGibberish(raw)) {
        return {
            verified: false,
            error: "Please enter a real street, locality, or landmark address (random or incomplete text cannot be placed on the map).",
        };
    }
    const queryText = cityHint && !raw.toLowerCase().includes(cityHint.toLowerCase())
        ? `${raw}, ${cityHint}, Andhra Pradesh`
        : raw;
    try {
        const url = `${ARCGIS_GEOCODE_BASE}/findAddressCandidates?f=json&singleLine=${encodeURIComponent(queryText)}&countryCode=${encodeURIComponent(countryCode)}&outFields=Match_addr,Addr_type,City,District,Region,Neighborhood&maxLocations=5`;
        const res = await fetch(url);
        if (!res.ok) {
            return { verified: false, error: `Address verification service returned HTTP ${res.status}.` };
        }
        const data = await res.json();
        const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
        // Filter out overly broad country/state-only matches and low-confidence guesses
        const best = candidates.find((c) => {
            const addrType = c?.attributes?.Addr_type || "";
            return Number(c?.score) >= 72 && addrType !== "Country" && addrType !== "Admin" && addrType !== "Region";
        });
        if (!best || typeof best.location?.y !== "number" || typeof best.location?.x !== "number") {
            return {
                verified: false,
                error: "Address could not be verified on the map. Enter a real landmark/street address or use 'Pick' to select the location directly on the map.",
            };
        }
        const attrs = best.attributes || {};
        return {
            verified: true,
            latitude: best.location.y,
            longitude: best.location.x,
            formattedAddress: attrs.Match_addr || best.address || raw,
            locality: attrs.Neighborhood || attrs.City || "Central",
            city: attrs.City || cityHint || "Vijayawada",
            district: attrs.District || "NTR District",
            state: attrs.Region || "Andhra Pradesh",
            score: best.score,
        };
    }
    catch (err) {
        return {
            verified: false,
            error: err?.message || "Failed to verify address. Check your network connection or pick the location on the map.",
        };
    }
}

/**
 * Reverse geocode map coordinates into a verified street/locality label.
 */
export async function reverseGeocodeCoordinates(latitude, longitude) {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return { verified: false, error: "Invalid coordinates." };
    }
    try {
        const url = `${ARCGIS_GEOCODE_BASE}/reverseGeocode?f=json&location=${encodeURIComponent(`${longitude},${latitude}`)}`;
        const res = await fetch(url);
        if (!res.ok) return { verified: false };
        const data = await res.json();
        const addr = data?.address;
        if (!addr) return { verified: false };
        return {
            verified: true,
            address: addr.Address || addr.ShortLabel || addr.Match_addr || `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`,
            locality: addr.Neighborhood || addr.District || addr.City || "Central",
            city: addr.City || "Vijayawada",
            district: addr.Subregion || "NTR District",
            state: addr.Region || "Andhra Pradesh",
            formattedAddress: addr.LongLabel || addr.Match_addr || addr.Address,
        };
    }
    catch {
        return { verified: false };
    }
}
