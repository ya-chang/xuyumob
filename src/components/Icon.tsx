import type { CSSProperties, ReactNode } from "react";

import messageCircle from "../assets/icons/message-circle.svg?raw";
import users from "../assets/icons/users.svg?raw";
import image from "../assets/icons/image.svg?raw";
import user from "../assets/icons/user.svg?raw";
import chevronLeft from "../assets/icons/chevron-left.svg?raw";
import chevronRight from "../assets/icons/chevron-right.svg?raw";
import plus from "../assets/icons/plus.svg?raw";
import search from "../assets/icons/search.svg?raw";
import settings from "../assets/icons/settings.svg?raw";
import info from "../assets/icons/info.svg?raw";
import database from "../assets/icons/database.svg?raw";
import palette from "../assets/icons/palette.svg?raw";
import puzzle from "../assets/icons/puzzle.svg?raw";
import server from "../assets/icons/server.svg?raw";
import lock from "../assets/icons/lock.svg?raw";
import bell from "../assets/icons/bell.svg?raw";
import send from "../assets/icons/send.svg?raw";
import x from "../assets/icons/x.svg?raw";
import moreHorizontal from "../assets/icons/more-horizontal.svg?raw";
import arrowLeft from "../assets/icons/arrow-left.svg?raw";
import smile from "../assets/icons/smile.svg?raw";
import sparkles from "../assets/icons/sparkles.svg?raw";
import circleAlert from "../assets/icons/circle-alert.svg?raw";
import wifiOff from "../assets/icons/wifi-off.svg?raw";
import folderOpen from "../assets/icons/folder-open.svg?raw";
import shield from "../assets/icons/shield.svg?raw";
import keyRound from "../assets/icons/key-round.svg?raw";
import hardDrive from "../assets/icons/hard-drive.svg?raw";
import rotateCcw from "../assets/icons/rotate-ccw.svg?raw";
import check from "../assets/icons/check.svg?raw";
import heart from "../assets/icons/heart.svg?raw";
import save from "../assets/icons/save.svg?raw";
import pencil from "../assets/icons/pencil.svg?raw";
import trash2 from "../assets/icons/trash-2.svg?raw";

/** 图标全部来自用户上传的 lucide 图标包（ISC），构建期内联，不发起网络请求。 */
const ICONS: Record<string, string> = {
  "message-circle": messageCircle,
  users,
  image,
  user,
  "chevron-left": chevronLeft,
  "chevron-right": chevronRight,
  plus,
  search,
  settings,
  info,
  database,
  palette,
  puzzle,
  server,
  lock,
  bell,
  send,
  x,
  "more-horizontal": moreHorizontal,
  "arrow-left": arrowLeft,
  smile,
  sparkles,
  "circle-alert": circleAlert,
  "wifi-off": wifiOff,
  "folder-open": folderOpen,
  shield,
  "key-round": keyRound,
  "hard-drive": hardDrive,
  "rotate-ccw": rotateCcw,
  check,
  heart,
  save,
  pencil,
  "trash-2": trash2,
};

export type IconName = keyof typeof ICONS;

export interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
  style?: CSSProperties;
}

export function Icon({ name, size = 22, className, style }: IconProps) {
  const svg = ICONS[name];
  return (
    <span
      className={`icon${className ? ` ${className}` : ""}`}
      aria-hidden="true"
      style={{ width: size, height: size, ...style }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export function IconLabel({ icon, children }: { icon: IconName; children: ReactNode }) {
  return (
    <span className="icon-label">
      <Icon name={icon} size={20} />
      <span>{children}</span>
    </span>
  );
}