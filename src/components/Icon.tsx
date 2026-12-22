import { memo, type CSSProperties, type ReactNode } from "react";

import aperture from "../assets/icons/aperture.svg?raw";
import arrowLeft from "../assets/icons/arrow-left.svg?raw";
import arrowUp from "../assets/icons/arrow-up.svg?raw";
import bell from "../assets/icons/bell.svg?raw";
import camera from "../assets/icons/camera.svg?raw";
import check from "../assets/icons/check.svg?raw";
import chevronDown from "../assets/icons/chevron-down.svg?raw";
import chevronLeft from "../assets/icons/chevron-left.svg?raw";
import chevronRight from "../assets/icons/chevron-right.svg?raw";
import circleAlert from "../assets/icons/circle-alert.svg?raw";
import circlePlus from "../assets/icons/circle-plus.svg?raw";
import copy from "../assets/icons/copy.svg?raw";
import crop from "../assets/icons/crop.svg?raw";
import database from "../assets/icons/database.svg?raw";
import download from "../assets/icons/download.svg?raw";
import eye from "../assets/icons/eye.svg?raw";
import eyeOff from "../assets/icons/eye-off.svg?raw";
import file from "../assets/icons/file.svg?raw";
import folderOpen from "../assets/icons/folder-open.svg?raw";
import globe from "../assets/icons/globe.svg?raw";
import hardDrive from "../assets/icons/hard-drive.svg?raw";
import heart from "../assets/icons/heart.svg?raw";
import history from "../assets/icons/history.svg?raw";
import image from "../assets/icons/image.svg?raw";
import imagePlus from "../assets/icons/image-plus.svg?raw";
import info from "../assets/icons/info.svg?raw";
import keyRound from "../assets/icons/key-round.svg?raw";
import lock from "../assets/icons/lock.svg?raw";
import mapPin from "../assets/icons/map-pin.svg?raw";
import messageCircle from "../assets/icons/message-circle.svg?raw";
import messageSquare from "../assets/icons/message-square.svg?raw";
import mic from "../assets/icons/mic.svg?raw";
import monitor from "../assets/icons/monitor.svg?raw";
import moon from "../assets/icons/moon.svg?raw";
import moreHorizontal from "../assets/icons/more-horizontal.svg?raw";
import palette from "../assets/icons/palette.svg?raw";
import pencil from "../assets/icons/pencil.svg?raw";
import plus from "../assets/icons/plus.svg?raw";
import puzzle from "../assets/icons/puzzle.svg?raw";
import rotateCcw from "../assets/icons/rotate-ccw.svg?raw";
import save from "../assets/icons/save.svg?raw";
import search from "../assets/icons/search.svg?raw";
import send from "../assets/icons/send.svg?raw";
import server from "../assets/icons/server.svg?raw";
import settings from "../assets/icons/settings.svg?raw";
import shield from "../assets/icons/shield.svg?raw";
import smile from "../assets/icons/smile.svg?raw";
import sparkles from "../assets/icons/sparkles.svg?raw";
import square from "../assets/icons/square.svg?raw";
import trash from "../assets/icons/trash.svg?raw";
import trash2 from "../assets/icons/trash-2.svg?raw";
import triangleAlert from "../assets/icons/triangle-alert.svg?raw";
import user from "../assets/icons/user.svg?raw";
import users from "../assets/icons/users.svg?raw";
import volume2 from "../assets/icons/volume-2.svg?raw";
import wifiOff from "../assets/icons/wifi-off.svg?raw";
import x from "../assets/icons/x.svg?raw";
import zoomIn from "../assets/icons/zoom-in.svg?raw";

/**
 * 图标全部来自用户上传的 Lucide SVG 全集（ISC），只取项目实际用到的 58 个
 * 落 src/assets/icons，构建期内联（?raw），不发起网络请求、不全量塞包（轻量化）。
 * 一色细线（currentColor）：design-taste「one-color icons」+ M3 primary 角色随上下文着色。
 * warning/alert/plus-circle/volume/pin 为旧调用名别名，指向现行 Lucide 图形，
 * 保证映射完整、无缺图标空块；未知名字（插件声明）兜底 message-circle，同样不空块。
 */
const ICONS: Record<string, string> = {
  aperture,
  "arrow-left": arrowLeft,
  "arrow-up": arrowUp,
  bell,
  camera,
  check,
  "chevron-down": chevronDown,
  "chevron-left": chevronLeft,
  "chevron-right": chevronRight,
  "circle-alert": circleAlert,
  "circle-plus": circlePlus,
  copy,
  crop,
  database,
  download,
  eye,
  "eye-off": eyeOff,
  file,
  "folder-open": folderOpen,
  globe,
  "hard-drive": hardDrive,
  heart,
  history,
  image,
  "image-plus": imagePlus,
  info,
  "key-round": keyRound,
  lock,
  "map-pin": mapPin,
  "message-circle": messageCircle,
  "message-square": messageSquare,
  mic,
  monitor,
  moon,
  "more-horizontal": moreHorizontal,
  palette,
  pencil,
  plus,
  puzzle,
  "rotate-ccw": rotateCcw,
  save,
  search,
  send,
  server,
  settings,
  shield,
  smile,
  sparkles,
  square,
  trash,
  "trash-2": trash2,
  "triangle-alert": triangleAlert,
  user,
  users,
  "volume-2": volume2,
  "wifi-off": wifiOff,
  x,
  "zoom-in": zoomIn,
  warning: triangleAlert,
  alert: triangleAlert,
  "plus-circle": circlePlus,
  volume: volume2,
  pin: mapPin,
};

export type IconName = keyof typeof ICONS;

export interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
  style?: CSSProperties;
}

export const Icon = memo(function Icon({ name, size = 22, className, style }: IconProps) {
  const svg = ICONS[name] ?? ICONS["message-circle"];
  return (
    <span
      className={`icon${className ? ` ${className}` : ""}`}
      aria-hidden="true"
      style={{ width: size, height: size, ...style }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
});

export function IconLabel({ icon, children }: { icon: IconName; children: ReactNode }) {
  return (
    <span className="icon-label">
      <Icon name={icon} size={20} />
      <span>{children}</span>
    </span>
  );
}
