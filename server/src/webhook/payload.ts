// The Notehub route payload, as sent to the webhook. Body fields follow the
// sono_board firmware (comments name the source file that produces them).

export interface NotehubEvent {
  event: string;
  session: string;
  best_id: string;
  device: string;
  product: string;
  received: number;
  req: string;
  when: number;
  file: string;
  note: string;
  updates: number;
  body: {
    // data.qo / sensors.qo — current firmware (kv_app.h keys, sanitized by
    // data_serializer.c's sanitize_key() which replaces '.' with '_' on the wire)
    flow_sensor_1_volume_flow_rate?: number;
    flow_sensor_1_totalizer?: number;
    flow_sensor_1_delta_tof?: number;
    flow_sensor_1_sample_number?: number;
    flow_sensor_1_saturated_flow_count?: number;
    flow_sensor_1_total_tof_dns?: number;
    flow_sensor_1_total_tof_ups?: number;
    // seconds flow_sensor_1_totalizer covers: the totalizer is the volume since
    // the previous accepted data.qo (commit-after-push), not a running total
    flow_sensor_1_period_s?: number;
    flow_sensor_1_msp_error_count?: number;
    flow_sensor_1_msp_last_error?: number;
    cloud_trigger?: 'scheduled' | 'manual' | 'boot';
    // data.qo — legacy firmware still live on some fleet devices (pre-kv_app.h
    // data_serializer.c, flat PascalCase keys, no "flow_sensor.1." namespace)
    VolumeFlowRate?: number;
    Totalizer?: number;
    DeltaTOF?: number;
    SampleNumber?: number;
    SaturationFlowCount?: number;
    TotalTOF_DNS?: number;
    TotalTOF_UPS?: number;
    // battery.qo (battery_controller.c) — current firmware only
    battery_soc_pct?: number;
    battery_voltage_mv?: number;
    // fw 2.8.0+: soc/voltage only sent with a battery board and monitoring on
    battery_present?: boolean;
    battery_board?: string;
    // settings.qo (settings_controller.c) — compact device identity for NFC
    settings_nfc_short_id?: number;
    // env.qo (env_controller.c, SHT40 on carrier E) — values omitted when !env_valid
    env_valid?: boolean;
    env_temperature_c?: number;
    env_humidity_rh?: number;
    // fw 2.8.0+: every valid sample since the previous accepted env.qo
    env_temperature_min_c?: number;
    env_temperature_max_c?: number;
    env_temperature_avg_c?: number;
    env_humidity_min_rh?: number;
    env_humidity_max_rh?: number;
    env_humidity_avg_rh?: number;
    env_samples?: number;
    env_period_s?: number;
    // health.qo (health_controller.c)
    health_fw_version?: string;
    health_uptime_ms?: number;
    health_reset_cause?: number;
    // quality.qo (quality_soak_controller.c) — cumulative since boot / soak reset
    quality_soak_cycles?: number;
    quality_soak_error_cycles?: number;
    quality_soak_warmup_cycles?: number;
    quality_soak_score_sum?: number;
    quality_soak_score_min?: number;
    quality_soak_score_windowed?: number;
    quality_soak_amp_recent_mean?: number;
    quality_soak_reason_dominant?: number;
    quality_soak_reset_count?: number;
    quality_soak_stream_on?: boolean;
    quality_soak_sub_amp_sum?: number;
    quality_soak_sub_lock_sum?: number;
    quality_soak_sub_rep_sum?: number;
    quality_soak_sub_plaus_sum?: number;
    quality_soak_sub_amp_min?: number;
    quality_soak_sub_lock_min?: number;
    quality_soak_sub_rep_min?: number;
    quality_soak_sub_plaus_min?: number;
    quality_soak_family_amp_hits?: number;
    quality_soak_family_lock_hits?: number;
    quality_soak_family_rep_hits?: number;
    quality_soak_family_plaus_hits?: number;
    quality_soak_missed_blocks?: number;
    // _health.qo (Notecard system health, not app telemetry)
    battery_level?: number;
    voltage?: number;
    temp?: number;
    bars?: number;
    // _session.qo
    why?: string;
    // alarm.qo — current firmware (cloud_sync_raise_alarm: flat { code, message })
    code?: number;
    message?: string;
    // alarm.qo — legacy firmware seen sending a nested shape, e.g. { flow: { status, value } }
    flow?: { status?: string; value?: number };
    [key: string]: any;
  };
  where_olc?: string;
  where_lat?: number;
  where_lon?: number;
  where_location?: string;
  where_country?: string;
  where_timezone?: string;
  tower_when?: number;
  tower_lat?: number;
  tower_lon?: number;
}
