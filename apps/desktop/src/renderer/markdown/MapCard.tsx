import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";

import {
  drawVectorMap,
  prepareTile,
  readMapColours,
  VECTOR_TILE_MAX_ZOOM,
  type PreparedTile,
} from "./vector-map";
import "./map-card.css";

interface MapPlace {
  readonly description?: string;
  readonly imageUrl?: string;
  readonly lat: number;
  readonly lon: number;
  readonly name: string;
  readonly url?: string;
}

interface MapCardData {
  readonly places: readonly MapPlace[];
  readonly title?: string;
}

const TILE_SIZE = 256;
const MAP_HEIGHT = 280;
const MIN_ZOOM = 3;
const MAX_ZOOM = 17;
const OSM_COPYRIGHT_URL = "https://www.openstreetmap.org/copyright";
const IMAGE_HOSTS = new Set(["upload.wikimedia.org", "thumb.wikimedia.org"]);

function safeUrl(
  value: unknown,
  hosts?: ReadonlySet<string>,
): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (!hosts || hosts.has(url.hostname))
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseMapCardData(raw: string): MapCardData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record["places"])) return null;
  const places: MapPlace[] = [];
  for (const entry of record["places"].slice(0, 12)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const { description, lat, lon, name } = item;
    if (
      typeof name !== "string" ||
      !name.trim() ||
      typeof lat !== "number" ||
      typeof lon !== "number" ||
      !(Math.abs(lat) <= 85) ||
      !(Math.abs(lon) <= 180)
    ) {
      continue;
    }
    const imageUrl = safeUrl(item["imageUrl"], IMAGE_HOSTS);
    const url = safeUrl(item["url"]);
    places.push({
      ...(typeof description === "string" && description.trim()
        ? { description: description.trim() }
        : {}),
      ...(imageUrl ? { imageUrl } : {}),
      lat,
      lon,
      name: name.trim(),
      ...(url ? { url } : {}),
    });
  }
  if (places.length === 0) return null;
  return {
    places,
    ...(typeof record["title"] === "string" && record["title"].trim()
      ? { title: record["title"].trim() }
      : {}),
  };
}

/** Position on the whole world map, in pixels, at one zoom level. */
function project(lat: number, lon: number, zoom: number) {
  const size = TILE_SIZE * 2 ** zoom;
  const sin = Math.sin((lat * Math.PI) / 180);
  return {
    x: ((lon + 180) / 360) * size,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size,
  };
}

/** The closest view that still shows every place, with room for the pins. */
function fitView(places: readonly MapPlace[], width: number) {
  for (let zoom = 16; zoom >= MIN_ZOOM; zoom -= 1) {
    const points = places.map((place) => project(place.lat, place.lon, zoom));
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const spanX = Math.max(...xs) - Math.min(...xs);
    const spanY = Math.max(...ys) - Math.min(...ys);
    if (
      (spanX <= width - 80 && spanY <= MAP_HEIGHT - 90) ||
      zoom === MIN_ZOOM
    ) {
      return {
        x: (Math.max(...xs) + Math.min(...xs)) / 2,
        y: (Math.max(...ys) + Math.min(...ys)) / 2,
        zoom,
      };
    }
  }
  return { x: 0, y: 0, zoom: MIN_ZOOM };
}

// Shared by every map, so scrolling back to one does not load it again.
const loadedTiles = new Map<string, Promise<string | null>>();

function loadTile(z: number, x: number, y: number): Promise<string | null> {
  const key = `${z}/${x}/${y}`;
  const known = loadedTiles.get(key);
  if (known) return known;
  const request = (
    window.teyrin?.mapTile?.({ x, y, z }) ?? Promise.resolve(null)
  ).catch(() => null);
  if (loadedTiles.size > 300) {
    const oldest = loadedTiles.keys().next().value;
    if (oldest) loadedTiles.delete(oldest);
  }
  loadedTiles.set(key, request);
  void request.then((tile) => {
    if (!tile) loadedTiles.delete(key);
  });
  return request;
}

const preparedTiles = new Map<string, Promise<PreparedTile | null>>();

function loadPreparedTile(
  z: number,
  x: number,
  y: number,
): Promise<PreparedTile | null> {
  const key = `${z}/${x}/${y}`;
  const known = preparedTiles.get(key);
  if (known) return known;
  const language = navigator.language.split("-")[0]?.toLowerCase() ?? "en";
  const request = (
    window.teyrin?.mapShapes?.({ x, y, z }) ?? Promise.resolve(null)
  )
    .then((bytes) => (bytes ? prepareTile(bytes, { x, y, z }, language) : null))
    .catch(() => null);
  if (preparedTiles.size > 60) {
    const oldest = preparedTiles.keys().next().value;
    if (oldest) preparedTiles.delete(oldest);
  }
  preparedTiles.set(key, request);
  void request.then((tile) => {
    if (!tile) preparedTiles.delete(key);
  });
  return request;
}

interface MapView {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

/** Every square that some of the view falls on. */
function tilesInView(
  left: number,
  top: number,
  width: number,
  viewZoom: number,
  tileZoom: number,
): readonly { readonly x: number; readonly y: number }[] {
  const size = TILE_SIZE * 2 ** (viewZoom - tileZoom);
  const side = 2 ** tileZoom;
  const tiles: { readonly x: number; readonly y: number }[] = [];
  for (let y = Math.floor(top / size); y * size < top + MAP_HEIGHT; y += 1) {
    for (let x = Math.floor(left / size); x * size < left + width; x += 1) {
      if (x >= 0 && y >= 0 && x < side && y < side) tiles.push({ x, y });
    }
  }
  return tiles;
}

function useTheme(): string {
  const read = () => document.documentElement.dataset["theme"] ?? "";
  const [theme, setTheme] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()));
    observer.observe(document.documentElement, {
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);
  return theme;
}

/** Teyrin's own map. Says so when it is not available, for the pictures. */
function ShapesMap({
  left,
  onReady,
  onUnavailable,
  places,
  top,
  view,
  width,
}: {
  readonly left: number;
  readonly onReady: () => void;
  readonly onUnavailable: () => void;
  readonly places: readonly MapPlace[];
  readonly top: number;
  readonly view: MapView;
  readonly width: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const theme = useTheme();
  const [tiles, setTiles] = useState<ReadonlyMap<string, PreparedTile>>(
    () => new Map(),
  );
  const tileZoom = Math.min(VECTOR_TILE_MAX_ZOOM, view.zoom - 1);
  const wanted = tilesInView(left, top, width, view.zoom, tileZoom)
    .map(({ x, y }) => `${tileZoom}/${x}/${y}`)
    .join(" ");

  useEffect(() => {
    let current = true;
    const keys = wanted.split(" ").filter(Boolean);
    void Promise.all(
      keys.map(async (key) => {
        const [z = 0, x = 0, y = 0] = key.split("/").map(Number);
        const tile = await loadPreparedTile(z, x, y);
        if (!current) return;
        if (!tile) {
          onUnavailable();
          return;
        }
        // While zooming, the old squares stay until the new ones are all in.
        setTiles((shown) =>
          [...shown.values()].some((other) => other.z !== z)
            ? shown
            : new Map([...shown, [key, tile]]),
        );
        return [key, tile] as const;
      }),
    ).then((loaded) => {
      if (!current) return;
      const all = loaded.filter((entry) => entry !== undefined);
      if (all.length < keys.length || all.length === 0) return;
      setTiles(new Map(all));
      onReady();
    });
    return () => {
      current = false;
    };
  }, [onReady, onUnavailable, wanted]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context || tiles.size === 0) return;
    const scale = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(MAP_HEIGHT * scale);
    drawVectorMap(context, [...tiles.values()], {
      colours: readMapColours(canvas),
      height: MAP_HEIGHT,
      left,
      pins: places.map((place) => {
        const point = project(place.lat, place.lon, view.zoom);
        return { x: point.x - left, y: point.y - top };
      }),
      scale,
      top,
      width,
      zoom: view.zoom,
    });
  }, [left, places, theme, tiles, top, view.zoom, width]);

  return (
    <canvas
      aria-hidden="true"
      className="map-card__canvas"
      data-testid="map-shapes"
      ref={canvasRef}
      style={{ height: MAP_HEIGHT, width }}
    />
  );
}

function MapTile({
  left,
  onResult,
  top,
  x,
  y,
  z,
}: {
  readonly left: number;
  readonly onResult: (loaded: boolean) => void;
  readonly top: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}) {
  const [source, setSource] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void loadTile(z, x, y).then((tile) => {
      if (!current) return;
      setSource(tile);
      onResult(tile !== null);
    });
    return () => {
      current = false;
    };
  }, [onResult, x, y, z]);
  return source ? (
    <img
      alt=""
      className="map-card__tile"
      draggable={false}
      src={source}
      style={{ left, top }}
    />
  ) : null;
}

export const MapCard = memo(function MapCard({
  closed,
  code,
  onOpenLink,
}: {
  readonly closed: boolean;
  readonly code: string;
  readonly onOpenLink?: ((url: string) => void) | undefined;
}): ReactNode {
  const data = useMemo(
    () => (closed ? parseMapCardData(code) : null),
    [closed, code],
  );
  if (!closed) {
    return (
      <div className="rich-card-loading" role="status">
        Drawing the map…
      </div>
    );
  }
  return data ? <MapFigure data={data} onOpenLink={onOpenLink} /> : null;
});

function MapFigure({
  data,
  onOpenLink,
}: {
  readonly data: MapCardData;
  readonly onOpenLink?: ((url: string) => void) | undefined;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const drag = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const [width, setWidth] = useState(0);
  const [moved, setMoved] = useState<{
    readonly x: number;
    readonly y: number;
    readonly zoom: number;
  } | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [mapState, setMapState] = useState<"loading" | "ready" | "missing">(
    "loading",
  );
  const [usePictures, setUsePictures] = useState(
    () => !window.teyrin?.mapShapes,
  );

  useEffect(() => {
    const element = frameRef.current;
    if (!element) return undefined;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry?.contentRect.width ?? 0);
      if (next > 0) setWidth(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const onTile = useMemo(
    () => (loaded: boolean) =>
      setMapState((state) =>
        loaded ? "ready" : state === "loading" ? "missing" : state,
      ),
    [],
  );
  const onShapes = useMemo(() => () => setMapState("ready"), []);
  const onNoShapes = useMemo(() => () => setUsePictures(true), []);
  const view = moved ?? fitView(data.places, width || 640);
  const left = view.x - (width || 640) / 2;
  const top = view.y - MAP_HEIGHT / 2;
  const tiles =
    usePictures && width > 0
      ? tilesInView(left, top, width, view.zoom, view.zoom)
      : [];

  const anyPhotos = data.places.some((place) => place.imageUrl);
  const zoomBy = (step: number) => {
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, view.zoom + step));
    const scale = 2 ** (zoom - view.zoom);
    setMoved({ x: view.x * scale, y: view.y * scale, zoom });
  };
  const choose = (index: number, fromMap: boolean) => {
    setSelected(index);
    const place = data.places[index]!;
    if (fromMap) {
      listRef.current?.children[index]?.scrollIntoView({
        behavior: "auto",
        block: "nearest",
        inline: "nearest",
      });
    } else {
      setMoved({
        ...project(place.lat, place.lon, view.zoom),
        zoom: view.zoom,
      });
    }
  };
  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button, a")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY };
  };
  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (!from) return;
    drag.current = { x: event.clientX, y: event.clientY };
    setMoved({
      x: view.x - (event.clientX - from.x),
      y: view.y - (event.clientY - from.y),
      zoom: view.zoom,
    });
  };
  const endDrag = () => {
    drag.current = null;
  };
  const link = (url: string, className: string, label: ReactNode) => (
    <a
      className={className}
      href={url}
      onClick={(event) => {
        if (!onOpenLink) return;
        event.preventDefault();
        onOpenLink(url);
      }}
      rel="noopener noreferrer"
      target="_blank"
    >
      {label}
    </a>
  );

  return (
    <section
      aria-label={data.title ?? "Map of the places in this answer"}
      className="map-card"
      data-testid="map-card"
    >
      {data.title && <h4 className="map-card__title">{data.title}</h4>}
      <div
        className={
          mapState === "missing"
            ? "map-card__frame map-card__frame--missing"
            : "map-card__frame"
        }
        onPointerCancel={endDrag}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        ref={frameRef}
      >
        {!usePictures && width > 0 && (
          <ShapesMap
            left={left}
            onReady={onShapes}
            onUnavailable={onNoShapes}
            places={data.places}
            top={top}
            view={view}
            width={width}
          />
        )}
        <div aria-hidden="true" className="map-card__tiles">
          {tiles.map((tile) => (
            <MapTile
              key={`${view.zoom}/${tile.x}/${tile.y}`}
              left={Math.round(tile.x * TILE_SIZE - left)}
              onResult={onTile}
              top={Math.round(tile.y * TILE_SIZE - top)}
              x={tile.x}
              y={tile.y}
              z={view.zoom}
            />
          ))}
        </div>
        {data.places.map((place, index) => {
          const point = project(place.lat, place.lon, view.zoom);
          return (
            <button
              aria-label={`${index + 1}: ${place.name}`}
              aria-pressed={selected === index}
              className="map-card__pin"
              key={`${place.name}-${index}`}
              onClick={() => choose(index, true)}
              style={{ left: point.x - left, top: point.y - top }}
              title={place.name}
              type="button"
            >
              {index + 1}
            </button>
          );
        })}
        <div className="map-card__zoom">
          <button
            aria-label="Zoom in"
            disabled={view.zoom >= MAX_ZOOM}
            onClick={() => zoomBy(1)}
            type="button"
          >
            +
          </button>
          <button
            aria-label="Zoom out"
            disabled={view.zoom <= MIN_ZOOM}
            onClick={() => zoomBy(-1)}
            type="button"
          >
            −
          </button>
        </div>
        {moved && (
          <button
            className="map-card__reset"
            onClick={() => {
              setMoved(null);
              setSelected(null);
            }}
            type="button"
          >
            Show all
          </button>
        )}
        {link(
          OSM_COPYRIGHT_URL,
          "map-card__credit",
          "© OpenStreetMap contributors",
        )}
      </div>
      <ol className="map-card__places" ref={listRef}>
        {data.places.map((place, index) => (
          <li
            className="map-card__place"
            data-selected={selected === index ? "true" : undefined}
            key={`${place.name}-${index}`}
          >
            <button
              className="map-card__place-main"
              onClick={() => choose(index, false)}
              type="button"
            >
              {place.imageUrl ? (
                <img
                  alt=""
                  className="map-card__photo"
                  loading="lazy"
                  onError={(event) => {
                    event.currentTarget.hidden = true;
                  }}
                  referrerPolicy="no-referrer"
                  src={place.imageUrl}
                />
              ) : (
                anyPhotos && (
                  <span aria-hidden="true" className="map-card__photo" />
                )
              )}
              <span className="map-card__place-name">
                <span aria-hidden="true" className="map-card__number">
                  {index + 1}
                </span>
                {place.name}
              </span>
              {place.description && (
                <span className="map-card__place-text">
                  {place.description}
                </span>
              )}
            </button>
            {place.url &&
              link(place.url, "map-card__place-link", "Read on Wikipedia")}
          </li>
        ))}
      </ol>
    </section>
  );
}
