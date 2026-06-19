import { apiClient } from './config';
import type {
  Army,
  Building,
  PartialUser,
  ProvinceLayout,
  ProvinceStateData,
  TroopType,
} from '../types';

export interface ObserverSnapshot {
  observedAt: string;
  users: Array<PartialUser & { login?: string; class?: string | null }>;
  layout: ProvinceLayout[];
  state: ProvinceStateData[];
  armies: Army[];
  troopTypes: TroopType[];
  buildings: Building[];
}

export const observerApi = {
  getSnapshot: async (): Promise<ObserverSnapshot> => {
    const response = await apiClient.get<ObserverSnapshot>('/observer/snapshot', {
      // @ts-ignore - public observer endpoint should not trigger auth refresh/redirect
      _skipAuthRedirect: true,
    });
    return response.data;
  },
};
