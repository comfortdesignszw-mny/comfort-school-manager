import { useEffect, useState } from 'react';
import { getSettings } from '../db';
import type { AppSettings } from '../types';
import { subscribeCloudDataUpdated } from '../services/cloudSyncService';

export function useCloudSettings(schoolId?: string): AppSettings {
  const [settings, setSettings] = useState<AppSettings>(() => getSettings(schoolId));

  useEffect(() => {
    setSettings(getSettings(schoolId));
    return subscribeCloudDataUpdated((detail) => {
      if (!schoolId || !detail?.schoolId || detail.schoolId.toLowerCase() === schoolId.toLowerCase()) {
        setSettings(getSettings(schoolId));
      }
    });
  }, [schoolId]);

  return settings;
}
