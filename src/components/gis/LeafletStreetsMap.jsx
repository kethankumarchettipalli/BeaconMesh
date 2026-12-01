import React, { useEffect, useRef, useState } from "react";
import { Plus, Minus, RotateCcw } from "lucide-react";
import { DEFAULT_GIS_VIEW } from "@/lib/gis/gis-config";

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export const LeafletStreetsMap = ({
  role = "CITIZEN",
  incidents = [],
  safeZones = [],
  activeUserId,
  layerConfigs = [],
  initialCenter,
  initialZoom,
  onViewStateChange,
  onMapClick,
  onViewReady,
  showControls = true,
  className = "",
}) => {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const leafletRef = useRef(null);
  const layersRef = useRef({
    safeZonesGroup: null,
    incidentsGroup: null,
    simulationGroup: null,
  });
  const onMapClickRef = useRef(onMapClick);
  const onViewStateChangeRef = useRef(onViewStateChange);
  onMapClickRef.current = onMapClick;
  onViewStateChangeRef.current = onViewStateChange;

  const [isLoaded, setIsLoaded] = useState(false);
  const targetCenter = initialCenter || DEFAULT_GIS_VIEW.center;
  const targetZoom = initialZoom || DEFAULT_GIS_VIEW.zoom;

  useEffect(() => {
    if (typeof window === "undefined" || !containerRef.current) return;
    let cancelled = false;
    let mapInstance = null;

    Promise.all([import("leaflet"), import("leaflet/dist/leaflet.css")]).then(([LModule]) => {
      if (cancelled || !containerRef.current) return;
      const L = LModule.default || LModule;
      leafletRef.current = L;

      mapInstance = L.map(containerRef.current, {
        center: [targetCenter.latitude, targetCenter.longitude],
        zoom: targetZoom,
        minZoom: DEFAULT_GIS_VIEW.minZoom || 4,
        maxZoom: 19,
        zoomControl: false,
      });
      mapRef.current = mapInstance;

      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "&copy; OpenStreetMap contributors",
        maxZoom: 19,
      }).addTo(mapInstance);

      const safeZonesGroup = L.layerGroup().addTo(mapInstance);
      const incidentsGroup = L.layerGroup().addTo(mapInstance);
      const simulationGroup = L.layerGroup();

      layersRef.current = {
        safeZonesGroup,
        incidentsGroup,
        simulationGroup,
      };

      const emitViewState = () => {
        if (!mapInstance || !onViewStateChangeRef.current) return;
        const c = mapInstance.getCenter();
        const z = mapInstance.getZoom();
        onViewStateChangeRef.current({
          center: { latitude: c.lat, longitude: c.lng },
          zoom: z,
          scale: Math.round(591657550.5 / Math.pow(2, z)),
          rotation: 0,
        });
      };

      mapInstance.on("moveend zoomend", emitViewState);
      mapInstance.on("click", (e) => {
        if (onMapClickRef.current && e?.latlng) {
          onMapClickRef.current({
            latitude: e.latlng.lat,
            longitude: e.latlng.lng,
          });
        }
      });

      setIsLoaded(true);
      emitViewState();

      if (onViewReady) {
        onViewReady({
          goTo: async ({ center, zoom }) => {
            if (!mapInstance || !Array.isArray(center) || center.length < 2) return;
            const [lon, lat] = center;
            if (Number.isFinite(lat) && Number.isFinite(lon)) {
              mapInstance.setView([lat, lon], zoom || mapInstance.getZoom(), { animate: true });
            }
          },
        });
      }
    });

    return () => {
      cancelled = true;
      if (mapInstance) {
        mapInstance.remove();
      }
      mapRef.current = null;
      layersRef.current = { safeZonesGroup: null, incidentsGroup: null, simulationGroup: null };
    };
  }, []);

  // Sync Safe Zones
  useEffect(() => {
    const L = leafletRef.current;
    const group = layersRef.current.safeZonesGroup;
    if (!L || !group || !isLoaded) return;
    group.clearLayers();
    const cfg = layerConfigs.find((c) => c.id === "safe-zones");
    const opacity = cfg?.opacity ?? 1;

    safeZones.forEach((sz) => {
      const lat = Number(sz.location?.latitude);
      const lon = Number(sz.location?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      const isMedical = sz.facilities?.some(
        (f) => f.toLowerCase().includes("medical") || f.toLowerCase().includes("hospital"),
      );
      const marker = L.circleMarker([lat, lon], {
        radius: 8,
        color: "#ffffff",
        weight: 2,
        fillColor: isMedical ? "#10b981" : "#22c55e",
        fillOpacity: 0.92 * opacity,
        opacity,
      });
      const capacityText = sz.capacity ? `${sz.availableCapacity ?? sz.capacity} / ${sz.capacity}` : "Standby";
      marker.bindPopup(`
        <div style="font-size:12px;font-family:sans-serif;line-height:1.4;min-width:180px;">
          <strong style="font-size:13px;">${escapeHtml(sz.name)}</strong>
          <p style="margin:4px 0 2px;"><strong>Status:</strong> ${escapeHtml(sz.operationalStatus || "OPEN")}</p>
          <p style="margin:2px 0;"><strong>Capacity:</strong> ${escapeHtml(capacityText)}</p>
          <p style="margin:2px 0;"><strong>Address:</strong> ${escapeHtml(sz.location?.address || sz.location?.locality || "Vijayawada")}</p>
        </div>
      `);
      marker.addTo(group);
    });
  }, [safeZones, layerConfigs, isLoaded]);

  // Sync Incidents
  useEffect(() => {
    const L = leafletRef.current;
    const group = layersRef.current.incidentsGroup;
    if (!L || !group || !isLoaded) return;
    group.clearLayers();
    const cfg = layerConfigs.find((c) => c.id === "distress-incidents");
    const opacity = cfg?.opacity ?? 1;

    const filtered =
      role === "CITIZEN"
        ? incidents.filter((inc) => inc.reportedBy === activeUserId || inc.reporterId === activeUserId)
        : incidents;

    filtered.forEach((inc) => {
      const lat = Number(inc.location?.latitude);
      const lon = Number(inc.location?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      const sevText = String(inc.severity || inc.priority || "High");
      const isCritical = sevText.toUpperCase() === "CRITICAL";
      const marker = L.circleMarker([lat, lon], {
        radius: isCritical ? 9 : 7,
        color: "#ffffff",
        weight: 2,
        fillColor: isCritical ? "#ef4444" : "#f59e0b",
        fillOpacity: 0.92 * opacity,
        opacity,
      });
      marker.bindPopup(`
        <div style="font-size:12px;font-family:sans-serif;line-height:1.4;min-width:180px;">
          <strong style="font-size:13px;">${escapeHtml(inc.title || inc.category || inc.type || "Incident")} (${escapeHtml(sevText)})</strong>
          <p style="margin:4px 0 2px;"><strong>ID:</strong> ${escapeHtml(inc.id)}</p>
          <p style="margin:2px 0;"><strong>Status:</strong> ${escapeHtml(inc.status)}</p>
          <p style="margin:4px 0 0;">${escapeHtml(inc.description || "No description provided.")}</p>
        </div>
      `);
      marker.addTo(group);
    });
  }, [incidents, role, activeUserId, layerConfigs, isLoaded]);

  // Sync Simulation Polygon + Layer Visibility
  useEffect(() => {
    const L = leafletRef.current;
    const map = mapRef.current;
    const { safeZonesGroup, incidentsGroup, simulationGroup } = layersRef.current;
    if (!L || !map || !isLoaded) return;

    if (simulationGroup && simulationGroup.getLayers().length === 0) {
      const poly = L.polygon(
        [
          [16.51, 80.57],
          [16.525, 80.59],
          [16.52, 80.615],
          [16.505, 80.635],
          [16.495, 80.65],
          [16.485, 80.63],
          [16.5, 80.6],
          [16.51, 80.57],
        ],
        {
          color: "#2563eb",
          weight: 2,
          fillColor: "#3b82f6",
          fillOpacity: 0.3,
        },
      );
      poly.bindPopup(
        `<div style="font-size:12px;font-family:sans-serif;"><strong>SIMULATION LAB: Krishna Basin Inundation</strong><p style="margin:4px 0 0;">Illustrative simulation scenario only.</p></div>`,
      );
      poly.addTo(simulationGroup);
    }

    const szCfg = layerConfigs.find((c) => c.id === "safe-zones");
    const incCfg = layerConfigs.find((c) => c.id === "distress-incidents");
    const simCfg = layerConfigs.find((c) => c.id === "simulation-flood");

    if (safeZonesGroup) {
      if (szCfg?.visible !== false && !map.hasLayer(safeZonesGroup)) map.addLayer(safeZonesGroup);
      if (szCfg?.visible === false && map.hasLayer(safeZonesGroup)) map.removeLayer(safeZonesGroup);
    }
    if (incidentsGroup) {
      if (incCfg?.visible !== false && !map.hasLayer(incidentsGroup)) map.addLayer(incidentsGroup);
      if (incCfg?.visible === false && map.hasLayer(incidentsGroup)) map.removeLayer(incidentsGroup);
    }
    if (simulationGroup) {
      if (simCfg?.visible && !map.hasLayer(simulationGroup)) map.addLayer(simulationGroup);
      if (!simCfg?.visible && map.hasLayer(simulationGroup)) map.removeLayer(simulationGroup);
    }
  }, [layerConfigs, isLoaded]);

  return (
    <div className={`relative w-full h-full overflow-hidden bg-muted/30 ${className}`}>
      <div ref={containerRef} className="w-full h-full z-0" />
      {!isLoaded && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/80 backdrop-blur-sm">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-signal border-t-transparent" />
            <span>Loading Leaflet Streets Map...</span>
          </div>
        </div>
      )}
      {showControls && isLoaded && (
        <div className="absolute right-4 bottom-20 z-20 flex flex-col gap-1.5 rounded-lg border border-border/80 bg-background/95 p-1 shadow-md backdrop-blur-md">
          <button
            type="button"
            onClick={() => mapRef.current?.zoomIn()}
            className="flex h-8 w-8 items-center justify-center rounded text-foreground hover:bg-muted transition-colors"
            title="Zoom In"
            aria-label="Zoom In"
          >
            <Plus className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => mapRef.current?.zoomOut()}
            className="flex h-8 w-8 items-center justify-center rounded text-foreground hover:bg-muted transition-colors"
            title="Zoom Out"
            aria-label="Zoom Out"
          >
            <Minus className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() =>
              mapRef.current?.setView(
                [DEFAULT_GIS_VIEW.center.latitude, DEFAULT_GIS_VIEW.center.longitude],
                DEFAULT_GIS_VIEW.zoom,
                { animate: true },
              )
            }
            className="flex h-8 w-8 items-center justify-center rounded text-foreground hover:bg-muted transition-colors"
            title="Reset Map View"
            aria-label="Reset Map View"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};
