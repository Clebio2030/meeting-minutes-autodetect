import { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { toast } from 'sonner';

/**
 * Fork feature ported onto the current upstream recording flow.
 *
 * The Rust meeting detector (src-tauri/src/meeting_detector) emits:
 * - `meeting-detected`      when a meeting app appears
 * - `auto-start-recording`  { meeting_name, app_name } if auto-start is on
 * - `auto-stop-recording`   when that meeting ends (only if it auto-started)
 *
 * Start/stop themselves are delegated to the official hooks
 * (useRecordingStart/useRecordingStop) so model-readiness checks, saving,
 * transcript processing and navigation behave exactly like a manual
 * start/stop. The old fork called backend commands directly with a
 * save_path, which no longer matches the upstream stop flow.
 */
interface UseMeetingDetectionAutoRecordingOptions {
  isRecording: boolean;
  onAutoStart: (meetingTitle: string) => Promise<void>;
  onAutoStop: () => Promise<void>;
}

interface AutoStartPayload {
  meeting_name?: string;
  app_name?: string;
}

interface MeetingDetectionSettings {
  enabled: boolean;
}

export function useMeetingDetectionAutoRecording({
  isRecording,
  onAutoStart,
  onAutoStop,
}: UseMeetingDetectionAutoRecordingOptions) {
  const isRecordingRef = useRef(isRecording);
  const onAutoStartRef = useRef(onAutoStart);
  const onAutoStopRef = useRef(onAutoStop);
  // Only auto-stop a recording this hook auto-started; never stop a
  // recording the user started manually. (The Rust side guards this too
  // via auto_recording_active; this is the frontend belt-and-braces.)
  const autoStartedRef = useRef(false);

  useEffect(() => {
    isRecordingRef.current = isRecording;
    if (!isRecording) {
      autoStartedRef.current = false;
    }
  }, [isRecording]);

  useEffect(() => {
    onAutoStartRef.current = onAutoStart;
    onAutoStopRef.current = onAutoStop;
  }, [onAutoStart, onAutoStop]);

  useEffect(() => {
    let cancelled = false;
    const unlisteners: (() => void)[] = [];

    const setup = async () => {
      try {
        // Resume monitoring after an app restart if the user left
        // detection enabled (settings persist on disk, the monitor task
        // does not). "already running" is expected and ignored.
        try {
          const settings = await invoke<MeetingDetectionSettings>(
            'get_meeting_detection_settings'
          );
          if (settings?.enabled) {
            await invoke('start_meeting_monitor').catch(() => undefined);
          }
        } catch {
          // Not running inside Tauri (plain browser dev) - nothing to resume.
        }

        const unlistenDetected = await listen<{ app_name: string }>(
          'meeting-detected',
          (event) => {
            toast.info(`${event.payload.app_name} meeting detected`, {
              description: 'Auto-recording will start if enabled in settings',
            });
          }
        );
        unlisteners.push(unlistenDetected);

        const unlistenAutoStart = await listen<AutoStartPayload>(
          'auto-start-recording',
          async (event) => {
            if (isRecordingRef.current) {
              console.log('Already recording, ignoring auto-start event');
              return;
            }
            const meetingName =
              event.payload.meeting_name ||
              `${event.payload.app_name || 'Detected'} Meeting`;
            try {
              autoStartedRef.current = true;
              await onAutoStartRef.current(meetingName);
              toast.success(
                `Recording started for ${event.payload.app_name || 'detected'} meeting`
              );
            } catch (error) {
              autoStartedRef.current = false;
              console.error('Failed to auto-start recording:', error);
              toast.error('Failed to auto-start recording');
            }
          }
        );
        unlisteners.push(unlistenAutoStart);

        const unlistenAutoStop = await listen('auto-stop-recording', async () => {
          if (!isRecordingRef.current || !autoStartedRef.current) {
            return;
          }
          try {
            autoStartedRef.current = false;
            await onAutoStopRef.current();
            toast.success('Recording stopped - meeting ended');
          } catch (error) {
            console.error('Failed to auto-stop recording:', error);
            toast.error('Failed to stop recording automatically');
          }
        });
        unlisteners.push(unlistenAutoStop);

        if (cancelled) {
          unlisteners.forEach((unlisten) => unlisten());
        }
      } catch (error) {
        // Plain-browser dev without Tauri: detection simply stays off.
        console.warn('Meeting detection listeners unavailable:', error);
      }
    };

    setup();

    return () => {
      cancelled = true;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, []);
}
