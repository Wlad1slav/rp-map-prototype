import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppBar, Button, Menu, MenuItem, Toolbar } from '@mui/material';
import { MapView } from '../../components/MapView';
import { observerApi, ObserverSnapshot } from '../../api/observer';
import { useAppDispatch, useAppSelector } from '../../store/hooks';
import { setActions } from '../../store/slices/actionsSlice';
import { setArmies, setTroopTypes } from '../../store/slices/armiesSlice';
import { setBuildings } from '../../store/slices/buildingsSlice';
import { setOtherUsers } from '../../store/slices/otherUsersSlice';
import { setMapMode, setProvinces } from '../../store/slices/provincesSlice';
import { setUser } from '../../store/slices/userSlice';
import type { Province, ProvinceLayout, ProvinceStateData } from '../../types';
import { MAP_MODE_OPTIONS } from '../../utils/mapModes';

const OBSERVER_USER_ID = '__observer__';
const OBSERVER_POLL_MS = 1000;

function mergeProvinceSnapshot(layout: ProvinceLayout[], state: ProvinceStateData[]): Province[] {
  const stateById = new Map(state.map((province) => [province.id, province]));
  return layout.map((province) => {
    const dynamic = stateById.get(province.id);
    return {
      ...province,
      userId: dynamic?.userId ?? null,
      localTroops: dynamic?.localTroops ?? 0,
      enemyHere: dynamic?.enemyHere ?? false,
      buildings: dynamic?.buildings ?? [],
      buildingCap: dynamic?.buildingCap ?? 0,
    };
  });
}

const ObserverTopBar: React.FC<{ observedAt: string | null }> = ({ observedAt }) => {
  const dispatch = useAppDispatch();
  const mapMode = useAppSelector((state) => state.provinces.mapMode);
  const provinces = useAppSelector((state) => state.provinces.provinces);
  const armies = useAppSelector((state) => state.armies.armies);
  const users = useAppSelector((state) => state.otherUsers.otherUsers);
  const [mapModeAnchorEl, setMapModeAnchorEl] = useState<HTMLElement | null>(null);
  const activeMapModeLabel = MAP_MODE_OPTIONS.find((option) => option.value === mapMode)?.label ?? 'Normal';
  const occupiedCount = provinces.filter((province) => province.userId).length;
  const displayTime = observedAt ? new Date(observedAt).toLocaleTimeString() : '...';

  return (
    <AppBar position="static">
      <Toolbar className="fixed top-0 flex w-full z-50 items-center bg-[#0e0e0e]/90 backdrop-blur-xl shadow-[0_4px_20px_rgba(0,0,0,0.5)] border-b border-outline-variant/10">
        <div className="flex w-full items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="px-4 py-2 rounded border border-outline-variant/20 bg-surface-container text-white font-headline font-bold text-[10px] uppercase tracking-widest">
              Observer
            </div>
            <Button
              id="observer-map-mode-button"
              className="flex items-center gap-2 px-4 py-2 bg-surface-container border border-outline-variant/20 rounded hover:bg-surface-container-high transition-all active:scale-95 text-white font-headline font-bold text-[10px] uppercase tracking-widest cursor-pointer"
              onClick={(event) => setMapModeAnchorEl(event.currentTarget)}
              aria-controls={mapModeAnchorEl ? 'observer-map-mode-menu' : undefined}
              aria-haspopup="menu"
              aria-expanded={mapModeAnchorEl ? 'true' : undefined}
            >
              <span className="material-symbols-outlined text-sm" data-icon="map">map</span>
              Map: {activeMapModeLabel}
            </Button>
            <Menu
              id="observer-map-mode-menu"
              anchorEl={mapModeAnchorEl}
              open={Boolean(mapModeAnchorEl)}
              onClose={() => setMapModeAnchorEl(null)}
              MenuListProps={{ 'aria-labelledby': 'observer-map-mode-button' }}
            >
              {MAP_MODE_OPTIONS.map((option) => (
                <MenuItem
                  key={option.value}
                  selected={option.value === mapMode}
                  onClick={() => {
                    dispatch(setMapMode(option.value));
                    setMapModeAnchorEl(null);
                  }}
                >
                  {option.label}
                </MenuItem>
              ))}
            </Menu>
          </div>
          <div className="flex items-center gap-4 px-4 py-2 bg-surface-container rounded-lg border border-outline-variant/15 text-white font-headline font-bold text-xs uppercase tracking-wider">
            <span>Users: {users.length}</span>
            <span>Provinces: {occupiedCount}/{provinces.length}</span>
            <span>Armies: {armies.length}</span>
            <span>Updated: {displayTime}</span>
          </div>
        </div>
      </Toolbar>
    </AppBar>
  );
};

export const ObserverPage: React.FC = () => {
  const dispatch = useAppDispatch();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [observedAt, setObservedAt] = useState<string | null>(null);
  const hasSnapshotRef = useRef(false);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  const applySnapshot = useCallback((snapshot: ObserverSnapshot) => {
    dispatch(setUser({
      id: OBSERVER_USER_ID,
      login: 'observer',
      countryName: 'Observer',
      color: '#f8fafc',
      money: 0,
      troops: 0,
      piety: 0,
      class: null,
      projectedIncome: 0,
      projectedPiety: null,
      projectedResearch: 0,
      projectedTroops: 0,
      isNew: false,
      provinces: [],
      completedResearch: [],
      researchPoints: 0,
      resources: { stone: 0, iron: 0, gold: 0, wood: 0 },
    }));
    dispatch(setOtherUsers(snapshot.users));
    dispatch(setProvinces(mergeProvinceSnapshot(snapshot.layout, snapshot.state)));
    dispatch(setActions([]));
    dispatch(setBuildings(snapshot.buildings));
    dispatch(setArmies(snapshot.armies));
    dispatch(setTroopTypes(snapshot.troopTypes));
    setObservedAt(snapshot.observedAt);
  }, [dispatch]);

  const fetchSnapshot = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const snapshot = await observerApi.getSnapshot();
      if (!mountedRef.current) return;
      applySnapshot(snapshot);
      hasSnapshotRef.current = true;
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!hasSnapshotRef.current) {
        setError(err instanceof Error ? err.message : 'Failed to load observer snapshot');
      }
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setLoading(false);
    }
  }, [applySnapshot]);

  useEffect(() => {
    mountedRef.current = true;
    void fetchSnapshot();
    const intervalId = window.setInterval(() => {
      void fetchSnapshot();
    }, OBSERVER_POLL_MS);
    return () => {
      mountedRef.current = false;
      window.clearInterval(intervalId);
    };
  }, [fetchSnapshot]);

  return (
    <div>
      <ObserverTopBar observedAt={observedAt} />
      <MapView loading={loading && !hasSnapshotRef.current} error={!hasSnapshotRef.current ? error : null} />
    </div>
  );
};
