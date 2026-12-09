import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';
import {
  getApiToken,
  getDriverPhotoUrl,
  getRouteDetails,
  WS_URL,
  type DriverPayload,
} from '../api/client';
import { useAuth } from './AuthContext';
import { useBooking } from './BookingContext';
import type { Coordinate, Place, RouteInfo } from '../types/booking';
import { decodePolyline } from '../utils/polyline';
import { parseBRL } from '../utils/money';
import { haversineMeters } from '../utils/geo';
import { rideLog } from '../services/rideLog';

export type RideStage = 'idle' | 'finding' | 'waiting' | 'in_race' | 'finished';
export type RideConnection = 'idle' | 'connecting' | 'open' | 'closed';
export type RideEndReason = 'no_driver' | 'driver_cancelled' | 'ride_ended';

export type RideDriver = DriverPayload;

export type RideFinalFare = {
  total: number | null;
  discount: number | null;
  priceToPay: number | null;
  discountLabel: string | null;
  paymentLabel: string | null;
  tolls: number | null;
};

type StopOptions = {
  preserveSummary?: boolean;
};

type RideContextValue = {
  stage: RideStage;
  statusId: number | null;
  connection: RideConnection;
  driver: RideDriver | null;
  driverPosition: Coordinate | null;
  driverPhotoUrl: string | null;
  liveRoute: RouteInfo | null;
  finalFare: RideFinalFare | null;
  endReason: RideEndReason | null;
  start: (raceId: string, initialStatusId?: number) => void;
  stop: (options?: StopOptions) => void;
  hydrateFinished: (race: CurrentRace) => void;
};

const RideContext = createContext<RideContextValue | null>(null);

type WsSocket = {
  close: () => void;
  send: (data: string) => void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
};

type WsConstructor = new (
  url: string,
  protocols?: string[],
  options?: { headers?: Record<string, string> },
) => WsSocket;

type RoutePayload = {
  polyline?: string;
  distance?: { value?: number };
  duration?: { value?: number };
};

type Point = { lat?: number | string; lng?: number | string; latitude?: number | string; longitude?: number | string };

type FarePayload = {
  total?: unknown;
  discount?: unknown;
  discountValue?: unknown;
  priceToPay?: unknown;
  raceDiscount?: { fare?: string; flag?: string };
  associatedPaymentMethod?: { name?: string; pindex?: number };
  tolls?: unknown;
};

type CurrentRace = FarePayload & {
  raceId?: string;
  statusId?: number;
  driver?: RideDriver;
  routeDriverPassenger?: RoutePayload;
  routeOriginDestination?: RoutePayload;
};

type RideMessage = {
  statusId?: number;
  payload?: FarePayload & {
    driver?: RideDriver & { position?: Point; addressAcceptedRace?: Point };
    currentRace?: CurrentRace;
    routeDriverPassenger?: RoutePayload;
    routeOriginDestination?: RoutePayload;
    position?: Point;
    polyline?: string;
    distance?: number;
    duration?: number;
    isFromReactNative?: boolean;
  };
};

function finalFareFrom(payload: FarePayload | null | undefined): RideFinalFare | null {
  if (!payload) return null;
  const total = parseBRL(payload.total);
  const discount = parseBRL(payload.discount);
  const priceToPay = parseBRL(payload.priceToPay);
  if (total === null && discount === null && priceToPay === null) return null;
  const tolls = Array.isArray(payload.tolls)
    ? payload.tolls.reduce<number | null>((sum, item) => {
        const value =
          typeof item === 'number'
            ? item
            : item && typeof item === 'object'
              ? parseBRL((item as { value?: unknown }).value)
              : null;
        return value === null ? sum : (sum ?? 0) + value;
      }, null)
    : null;
  return {
    total,
    discount,
    priceToPay,
    discountLabel: payload.raceDiscount?.fare?.trim() || null,
    paymentLabel: payload.associatedPaymentMethod?.name?.trim() || null,
    tolls,
  };
}

function coordinateFromPoint(point: Point | null | undefined): Coordinate | null {
  if (!point) return null;
  const latitude = Number(point.lat ?? point.latitude);
  const longitude = Number(point.lng ?? point.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return { latitude, longitude };
}

function routeFromPayload(
  payload: RoutePayload | undefined,
  durationMultiplier = 1,
  distanceMultiplier = 1,
): RouteInfo | null {
  if (!payload?.polyline) return null;
  const coordinates = decodePolyline(payload.polyline);
  if (coordinates.length < 2) return null;
  const distanceMeters = Number(payload.distance?.value ?? 0) * distanceMultiplier;
  const durationSeconds = Number(payload.duration?.value ?? 0) * durationMultiplier;
  if (!Number.isFinite(distanceMeters) || !Number.isFinite(durationSeconds)) return null;
  return {
    distanceMeters,
    durationSeconds,
    coordinates,
    polyline: payload.polyline,
    source: 'server',
  };
}

const KNOWN_RIDE_STATUSES = new Set([100, 103, 104, 110, 111, 112, 113, 114]);

function stageFor(statusId: number): RideStage | null {
  if (statusId === 100 || statusId === 110) return 'finding';
  if (statusId === 111) return 'waiting';
  if (statusId === 112) return 'in_race';
  if (statusId === 113 || statusId === 114) return 'finished';
  if (statusId === 99 || statusId === 103 || statusId === 104) return 'idle';
  return null;
}

// The original client treats 103 (cancellation) and 104 (reset on-street
// pairing / driver cancellation) as the same terminal state: WithoutRace.
function isTerminalStatus(statusId: number): boolean {
  return statusId === 103 || statusId === 104;
}

// The production server reports "no ride" as currentRace {statusId: 99}
// (WithoutRace) instead of currentRace: null. Normalize it to the local
// terminal status so the ride screen can leave the stale stage.
function normalizeStatus(statusId: number): number {
  return statusId === 99 ? 103 : statusId;
}

function isNoRace(race: CurrentRace | null | undefined): boolean {
  if (!race) return true;
  if (!race.raceId) return true;
  return isTerminalStatus(normalizeStatus(Number(race.statusId)));
}

function statusRank(statusId: number | null): number {
  if (statusId === 100 || statusId === 110) return 1;
  if (statusId === 111) return 2;
  if (statusId === 112) return 3;
  if (statusId === 113 || statusId === 114) return 4;
  return 0;
}

function placeAtCoordinate(coordinate: Coordinate, label: string): Place {
  const key = `${coordinate.latitude.toFixed(6)},${coordinate.longitude.toFixed(6)}`;
  return {
    id: `route-${key}`,
    label,
    shortLabel: label,
    coordinate,
  };
}

export function RideProvider({ children }: { children: ReactNode }) {
  const socketRef = useRef<WsSocket | null>(null);
  const connectRef = useRef<(raceId: string, attempt: number) => void>(() => undefined);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const watchdogTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconcileSeqRef = useRef(0);
  const raceIdRef = useRef<string | null>(null);
  const driverShapeRef = useRef('');

  const [stage, setStage] = useState<RideStage>('idle');
  const [statusId, setStatusId] = useState<number | null>(null);
  const [connection, setConnection] = useState<RideConnection>('idle');
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const [driver, setDriver] = useState<RideDriver | null>(null);
  const driverRef = useRef(driver);
  driverRef.current = driver;
  const [driverPosition, setDriverPosition] = useState<Coordinate | null>(null);
  const [driverPhotoUrl, setDriverPhotoUrl] = useState<string | null>(null);
  const [liveRoute, setLiveRoute] = useState<RouteInfo | null>(null);
  const [finalFare, setFinalFare] = useState<RideFinalFare | null>(null);
  const [endReason, setEndReason] = useState<RideEndReason | null>(null);
  const { profile, refreshProfile } = useAuth();
  const profileRef = useRef(profile);
  profileRef.current = profile;
  const { origin, destination } = useBooking();
  const originRef = useRef(origin);
  originRef.current = origin;
  const destinationRef = useRef(destination);
  destinationRef.current = destination;
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const statusRef = useRef(statusId);
  statusRef.current = statusId;
  const driverPositionRef = useRef(driverPosition);
  driverPositionRef.current = driverPosition;
  const liveRouteRef = useRef(liveRoute);
  liveRouteRef.current = liveRoute;
  const lastRouteRecalcRef = useRef(0);

  const clearReconnect = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const clearWatchdog = useCallback(() => {
    if (watchdogTimerRef.current) {
      clearInterval(watchdogTimerRef.current);
      watchdogTimerRef.current = null;
    }
  }, []);

  const clearHeartbeat = useCallback(() => {
    if (heartbeatTimerRef.current) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  }, []);

  const clearRideState = useCallback(() => {
    setStage('idle');
    setStatusId(103);
    setDriver(null);
    setDriverPosition(null);
    setLiveRoute(null);
    setFinalFare(null);
    driverShapeRef.current = '';
  }, []);

  const stop = useCallback(
    (options?: StopOptions) => {
      if (raceIdRef.current) rideLog.event('ride.stop', { raceId: raceIdRef.current });
      raceIdRef.current = null;
      clearReconnect();
      clearWatchdog();
      clearHeartbeat();
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.close();
      }
      setConnection('idle');
      if (!options?.preserveSummary) {
        setEndReason(null);
        clearRideState();
        setStatusId(null);
      }
    },
    [clearHeartbeat, clearReconnect, clearRideState, clearWatchdog],
  );

  const applyRace = useCallback(
    (race: CurrentRace, force = false) => {
      const rawStatus = Number(race.statusId ?? 100);
      const nextStatus = Number.isFinite(rawStatus) ? normalizeStatus(rawStatus) : 100;
      if (isTerminalStatus(nextStatus)) {
        setEndReason(stageRef.current === 'finding' ? 'no_driver' : 'driver_cancelled');
        clearRideState();
        return;
      }
      // A stale watchdog/profile response must not move the ride backwards
      // (for example 112 -> 111 or 111 -> 110).
      if (
        !force &&
        stageRef.current !== 'idle' &&
        statusRank(nextStatus) > 0 &&
        statusRank(statusRef.current) > statusRank(nextStatus)
      ) {
        rideLog.event('profile.ignored_regression', {
          raceId: race.raceId,
          currentStatus: statusRef.current,
          nextStatus,
        });
        return;
      }
      const sameStatus = statusRef.current === nextStatus;
      setStatusId(nextStatus);
      const nextStage = stageFor(nextStatus);
      if (nextStage) setStage(nextStage);
      if (race.driver) {
        const shape = Object.keys(race.driver).sort().join(',');
        if (shape !== driverShapeRef.current) {
          driverShapeRef.current = shape;
          rideLog.driver('profile.shape', race.driver, {
            raceId: race.raceId,
            statusId: nextStatus,
            shape,
          });
        }
        setDriver((current) => ({ ...current, ...race.driver }));
        const position =
          coordinateFromPoint(race.driver.addressAcceptedRace) ??
          coordinateFromPoint(race.driver.position);
        if (position && (force || !sameStatus || !driverPositionRef.current)) {
          setDriverPosition(position);
        }
      }
      const route =
        nextStatus === 111
          ? race.routeDriverPassenger ?? race.routeOriginDestination
          : race.routeOriginDestination ?? race.routeDriverPassenger;
      const nextRoute = routeFromPayload(route);
      if (nextRoute && (force || !sameStatus || !liveRouteRef.current)) {
        setLiveRoute(nextRoute);
      }
      if (nextStatus === 113 || nextStatus === 114) {
        const fare = finalFareFrom(race);
        if (fare) setFinalFare(fare);
      }
    },
    [clearRideState],
  );

  const reconcileProfile = useCallback(
    async (raceId: string) => {
      const seq = reconcileSeqRef.current + 1;
      reconcileSeqRef.current = seq;
      try {
        const nextProfile = await refreshProfile();
        if (seq !== reconcileSeqRef.current || raceIdRef.current !== raceId) return;
        const race = nextProfile?.currentRace;
        rideLog.event('profile.reconcile', {
          raceId,
          found: Boolean(race),
          foundRaceId: race?.raceId ?? null,
          statusId: race?.statusId ?? null,
          hasDriver: Boolean(race?.driver),
        });
        if (isNoRace(race)) {
          if (stageRef.current !== 'idle' && stageRef.current !== 'finished') {
            setEndReason(
              stageRef.current === 'finding' ? 'no_driver' : 'driver_cancelled',
            );
          }
          clearRideState();
          return;
        }
        if (!race || race.raceId !== raceId) return;
        applyRace(race);
      } catch {
        return;
      }
    },
    [applyRace, clearRideState, refreshProfile],
  );

  const startWatchdog = useCallback(
    (raceId: string) => {
      clearWatchdog();
      watchdogTimerRef.current = setInterval(() => {
        if (raceIdRef.current !== raceId) return;
        if (stageRef.current === 'idle' || stageRef.current === 'finished') return;
        void reconcileProfile(raceId);
      }, 30000);
    },
    [clearWatchdog, reconcileProfile],
  );

  // The original client sends the passenger origin as status 199 every 10s
  // while the FindingDriver screen is open. It is the only client -> server
  // frame the passenger app produces during dispatch.
  const startHeartbeat = useCallback(
    (raceId: string) => {
      clearHeartbeat();
      heartbeatTimerRef.current = setInterval(() => {
        if (raceIdRef.current !== raceId) return;
        if (stageRef.current !== 'finding') return;
        if (connectionRef.current !== 'open') return;
        const socket = socketRef.current;
        const place = originRef.current;
        if (!socket || !place) return;
        const currentProfile = profileRef.current;
        const cityId =
          currentProfile?.currentRace?.city?.cityId ?? currentProfile?.city?.cityId ?? '1';
        const payload = {
          lat: place.coordinate.latitude,
          lng: place.coordinate.longitude,
          cityId,
        };
        try {
          socket.send(JSON.stringify({ statusId: 199, payload }));
          rideLog.ws('location', { raceId, ...payload });
        } catch (error) {
          rideLog.ws('location_error', { raceId, error });
        }
      }, 10000);
    },
    [clearHeartbeat],
  );

  // The original recalculates the remaining route when a 102 frame is not
  // flagged as coming from the React Native driver app. We also recalculate
  // when the driver marker drifts far from the start of the displayed pickup
  // route, which keeps the map coherent when the server's accepted address is
  // stale. A short cooldown prevents hammering the routing endpoint.
  const recalculateRoute = useCallback(
    async (position: Coordinate, target: Place | null, reason: string) => {
      const raceId = raceIdRef.current;
      if (!raceId || !target) return;
      const now = Date.now();
      if (now - lastRouteRecalcRef.current < 8000) return;
      lastRouteRecalcRef.current = now;
      const from = placeAtCoordinate(position, 'Motorista');
      rideLog.event('route.recalc', {
        raceId,
        reason,
        driver: position,
        target: target.coordinate,
      });
      try {
        const nextRoute = await getRouteDetails(from, target);
        if (raceIdRef.current !== raceId) return;
        setLiveRoute(nextRoute);
      } catch (error) {
        rideLog.event('route.recalc_error', { raceId, reason, error });
      }
    },
    [],
  );

  const connect = useCallback(
    (raceId: string, attempt: number) => {
      const token = getApiToken();
      if (!token) {
        setConnection('closed');
        return;
      }

      const WebSocketCtor = WebSocket as unknown as WsConstructor;
      let socket: WsSocket;
      try {
        socket = new WebSocketCtor(WS_URL, [], {
          headers: { Authorization: `Bearer ${token}` },
        });
      } catch {
        setConnection('closed');
        return;
      }
      socketRef.current = socket;
      setConnection('connecting');
      rideLog.ws('connecting', { raceId, attempt, url: WS_URL });

      socket.onopen = () => {
        if (socketRef.current !== socket) return;
        rideLog.ws('open', { raceId, attempt });
        setConnection('open');
        void reconcileProfile(raceId);
      };

      socket.onmessage = (event) => {
        const raw = typeof event.data === 'string' ? event.data : String(event.data);
        rideLog.wsMessage(raw, { raceId, attempt });
        try {
          const message = JSON.parse(raw) as RideMessage;
          const payload = message.payload;
          const currentRace = payload?.currentRace;
          if (currentRace?.raceId && currentRace.raceId !== raceIdRef.current) return;
          const rawStatus = Number(message.statusId);
          if (!Number.isFinite(rawStatus)) return;

          if (rawStatus === 105) {
            void reconcileProfile(raceId);
            return;
          }

          // 99 is WithoutRace: let the profile decide whether the ride is gone.
          if (rawStatus === 99) {
            rideLog.ws('without_race', {
              raceId,
              currentRaceId: currentRace?.raceId ?? null,
            });
            void reconcileProfile(raceId);
            return;
          }

          // 102/213 are position and route frames, not ride status changes.
          if (rawStatus === 102) {
            const position = coordinateFromPoint(
              payload?.position ??
                payload?.driver?.position ??
                currentRace?.driver?.position,
            );
            if (position) {
              setDriverPosition(position);
              const currentStage = stageRef.current;
              const routeStart = liveRouteRef.current?.coordinates[0];
              const deviationMeters = routeStart
                ? haversineMeters(position, {
                    latitude: routeStart[1],
                    longitude: routeStart[0],
                  })
                : 0;
              const isFromDriverApp = Boolean(payload?.isFromReactNative);
              const target =
                currentStage === 'waiting'
                  ? originRef.current
                  : currentStage === 'in_race'
                    ? destinationRef.current
                    : null;
              const shouldRecalculate =
                !isFromDriverApp ||
                (currentStage === 'waiting' && deviationMeters > 500);
              if (target && shouldRecalculate) {
                void recalculateRoute(
                  position,
                  target,
                  isFromDriverApp ? 'deviation' : 'server',
                );
              }
            }
            rideLog.rideState('ws', {
              raceId,
              statusId: statusRef.current,
              stage: stageRef.current,
              hasDriver: Boolean(driverRef.current),
              position,
              hasRoute: Boolean(liveRouteRef.current),
            });
            return;
          }

          if (rawStatus === 213) {
            const nextRoute = routeFromPayload(
              {
                polyline: payload?.polyline,
                distance: { value: payload?.distance },
                duration: { value: payload?.duration },
              },
              60,
              1000,
            );
            if (nextRoute) setLiveRoute(nextRoute);
            rideLog.rideState('ws', {
              raceId,
              statusId: statusRef.current,
              stage: stageRef.current,
              hasDriver: Boolean(driverRef.current),
              position: null,
              hasRoute: Boolean(nextRoute),
            });
            return;
          }

          if (!KNOWN_RIDE_STATUSES.has(rawStatus)) {
            rideLog.ws('unknown_status', { raceId, statusId: rawStatus });
            return;
          }

          if ((rawStatus === 100 || rawStatus === 110) && !currentRace) {
            void reconcileProfile(raceId);
            return;
          }

          const currentStatus = Number(currentRace?.statusId);
          let nextStatus = rawStatus;
          if (Number.isFinite(currentStatus)) {
            if (currentStatus === 99) {
              nextStatus = 103;
            } else if (
              currentStatus === 103 ||
              currentStatus === 104 ||
              currentStatus === 113 ||
              currentStatus === 114
            ) {
              nextStatus = currentStatus;
            } else if (
              (rawStatus === 100 || rawStatus === 110) &&
              currentStatus > 100
            ) {
              nextStatus = currentStatus;
            }
          }
          if (isTerminalStatus(nextStatus)) {
            setEndReason(
              nextStatus === 104 || stageRef.current !== 'finding'
                ? 'driver_cancelled'
                : 'no_driver',
            );
            clearRideState();
            rideLog.rideState('ws', {
              raceId,
              statusId: nextStatus,
              stage: 'idle',
              hasDriver: false,
              position: null,
              hasRoute: false,
            });
            return;
          }

          setStatusId(nextStatus);
          const nextStage = stageFor(nextStatus);
          if (nextStage) setStage(nextStage);
          const nextDriver = payload?.driver ?? currentRace?.driver;
          if (nextDriver) {
            const shape = Object.keys(nextDriver).sort().join(',');
            if (shape !== driverShapeRef.current) {
              driverShapeRef.current = shape;
              rideLog.driver('ws.shape', nextDriver, {
                raceId,
                statusId: nextStatus,
                currentRaceId: currentRace?.raceId ?? null,
                shape,
              });
            }
            setDriver((current) => ({ ...current, ...nextDriver }));
          }
          const nextPosition =
            nextStatus === 111
              ? coordinateFromPoint(nextDriver?.addressAcceptedRace) ??
                coordinateFromPoint(currentRace?.driver?.addressAcceptedRace) ??
                coordinateFromPoint(payload?.position ?? payload?.driver?.position)
              : coordinateFromPoint(
                  payload?.position ??
                    payload?.driver?.position ??
                    currentRace?.driver?.position,
                );
          if (nextPosition) setDriverPosition(nextPosition);
          if (nextStatus === 111) {
            const nextRoute = routeFromPayload(
              payload?.routeDriverPassenger ?? currentRace?.routeDriverPassenger,
            );
            if (nextRoute) setLiveRoute(nextRoute);
          } else if (nextStatus === 112) {
            const nextRoute = routeFromPayload(
              payload?.routeOriginDestination ?? currentRace?.routeOriginDestination,
            );
            if (nextRoute) setLiveRoute(nextRoute);
          } else if (nextStatus === 100 || nextStatus === 110) {
            const nextRoute = routeFromPayload(
              currentRace?.routeDriverPassenger ?? currentRace?.routeOriginDestination,
            );
            if (nextRoute) setLiveRoute(nextRoute);
          }
          if (nextStatus === 113 || nextStatus === 114) {
            const fare = finalFareFrom(payload) ?? finalFareFrom(currentRace);
            if (fare) setFinalFare(fare);
          }
          rideLog.rideState('ws', {
            raceId,
            statusId: nextStatus,
            stage: stageFor(nextStatus),
            hasDriver: Boolean(nextDriver),
            position: nextPosition,
            hasRoute: Boolean(
              payload?.routeDriverPassenger ??
                currentRace?.routeDriverPassenger ??
                payload?.routeOriginDestination ??
                currentRace?.routeOriginDestination,
            ),
          });
        } catch (error) {
          rideLog.ws('parse_error', { raceId, attempt, raw, error });
          return;
        }
      };

      socket.onerror = () => {
        rideLog.ws('error', { raceId, attempt });
        if (socketRef.current === socket) setConnection('closed');
      };

      socket.onclose = () => {
        if (socketRef.current !== socket) return;
        setConnection('closed');
        clearReconnect();
        const delay = Math.min(1000 * 2 ** Math.min(attempt, 6), 10000);
        rideLog.ws('close', { raceId, attempt, reconnectInMs: delay });
        reconnectTimerRef.current = setTimeout(() => {
          if (socketRef.current === socket) connectRef.current(raceId, attempt + 1);
        }, delay);
        void reconcileProfile(raceId);
      };
    },
    [clearReconnect, clearRideState, recalculateRoute, reconcileProfile],
  );
  connectRef.current = connect;

  const start = useCallback(
    (raceId: string, initialStatusId?: number) => {
      rideLog.event('ride.start', { raceId, initialStatusId });
      stop();
      setEndReason(null);
      lastRouteRecalcRef.current = 0;
      raceIdRef.current = raceId;
      startWatchdog(raceId);
      const normalizedInitial =
        initialStatusId !== undefined ? normalizeStatus(initialStatusId) : undefined;
      const initialStage =
        normalizedInitial !== undefined ? stageFor(normalizedInitial) : null;
      setStage(initialStage ?? 'finding');
      setStatusId(normalizedInitial ?? 100);
      driverShapeRef.current = '';
      setDriver(null);
      setDriverPosition(null);
      setDriverPhotoUrl(null);
      setLiveRoute(null);
      setFinalFare(null);
      setConnection('connecting');

      const recovered = profileRef.current?.currentRace;
      if (recovered?.raceId === raceId) applyRace(recovered, true);

      connect(raceId, 0);
      startHeartbeat(raceId);
    },
    [applyRace, connect, startHeartbeat, startWatchdog, stop],
  );

  // Restore a finished ride from the profile without opening a WebSocket.
  // Used when the app is launched after the ride already ended, so RateRide
  // still has the driver and final fare available.
  const hydrateFinished = useCallback(
    (race: CurrentRace) => {
      stop();
      const rawStatus = Number(race.statusId ?? 114);
      setStatusId(Number.isFinite(rawStatus) ? rawStatus : 114);
      setStage('finished');
      if (race.driver) {
        setDriver({ ...race.driver });
        const position =
          coordinateFromPoint(race.driver.addressAcceptedRace) ??
          coordinateFromPoint(race.driver.position);
        if (position) setDriverPosition(position);
      }
      const fare = finalFareFrom(race);
      if (fare) setFinalFare(fare);
      setConnection('idle');
    },
    [stop],
  );

  const driverId = driver?.taxiDriverId ?? driver?.driverId;
  const cityId = profile?.currentRace?.city?.cityId ?? profile?.city?.cityId ?? '1';

  useEffect(() => {
    let active = true;
    setDriverPhotoUrl(null);
    if (!driverId) {
      return () => {
        active = false;
      };
    }
    void getDriverPhotoUrl(cityId, driverId).then((url) => {
      if (active) setDriverPhotoUrl(url);
    });
    return () => {
      active = false;
    };
  }, [cityId, driverId]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const raceId = raceIdRef.current;
      rideLog.event('app.active', { raceId, connection: connectionRef.current });
      if (nextState !== 'active' || !raceId) return;
      if (connectionRef.current === 'closed') connectRef.current(raceId, 0);
      void reconcileProfile(raceId);
    });
    return () => subscription.remove();
  }, [reconcileProfile]);

  useEffect(() => stop, [stop]);

  const value = useMemo(
    () => ({
      stage,
      statusId,
      connection,
      driver,
      driverPosition,
      driverPhotoUrl,
      liveRoute,
      finalFare,
      endReason,
      start,
      stop,
      hydrateFinished,
    }),
    [
      stage,
      statusId,
      connection,
      driver,
      driverPosition,
      driverPhotoUrl,
      liveRoute,
      finalFare,
      endReason,
      start,
      stop,
      hydrateFinished,
    ],
  );

  return <RideContext.Provider value={value}>{children}</RideContext.Provider>;
}

export function useRide() {
  const value = useContext(RideContext);
  if (!value) throw new Error('useRide must be used inside RideProvider');
  return value;
}
