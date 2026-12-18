import { ICON_PATHS } from './icons'

interface IconProps {
  name: string
  size?: number
  className?: string
}

export default function Icon({ name, size = 22, className = '' }: IconProps) {
  const body = ICON_PATHS[name]
  if (!body) return null
  return (
    <svg
      className={`icon ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: body }}
    />
  )
}
