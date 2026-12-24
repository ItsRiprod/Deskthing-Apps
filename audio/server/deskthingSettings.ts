import { DeskThing } from "@deskthing/server";
import { AppSettings, SETTING_TYPES } from "@deskthing/types";
import { MediaStore, PreferredPlayer } from "./mediaStore";

export const PREFERRED_PLAYER_SETTING = "preferred_player";

const audioSettings: AppSettings = {
  [PREFERRED_PLAYER_SETTING]: {
    id: PREFERRED_PLAYER_SETTING,
    label: "Preferred player",
    description:
      "Player to show and control when several are open (Windows only).",
    type: SETTING_TYPES.SELECT,
    value: "auto",
    options: [
      { label: "Automatic (recommended)", value: "auto" },
      { label: "JRiver Media Center", value: "jriver" },
      { label: "MediaMonkey", value: "mediamonkey" },
      { label: "VLC", value: "vlc" },
      { label: "MPC-HC or MPC-BE", value: "mpc" },
      { label: "Windows Media Player", value: "wmp" },
    ],
  },
};

export const applyAudioSettings = (
  settings: AppSettings | null | undefined,
): void => {
  const value = settings?.[PREFERRED_PLAYER_SETTING]?.value as
    | PreferredPlayer
    | undefined;
  MediaStore.getInstance().setPreferredPlayer(value);
};

export const initSettings = async (): Promise<void> => {
  await DeskThing.initSettings(audioSettings);
  applyAudioSettings(await DeskThing.getSettings());
};
