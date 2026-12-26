import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

const stroke = (size: number, props: IconProps) => ({
  'aria-hidden': true as const,
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  ...props,
})

/** The Astra mark: the "A" glyph, drawn in the current text colour. */
export function LogoMark({ size = 20, ...props }: IconProps) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="4 3 88 92" {...props}>
      <path fill="currentColor" d="M56 6L88 92L70 92L52.5 45C47 64 34 80 8 92C30 76 43 50 56 6Z" />
    </svg>
  )
}

export const CheckIcon = ({ size = 14, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M20 6 9 17l-5-5" />
  </svg>
)
export const ArrowRightIcon = ({ size = 14, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M5 12h14M13 6l6 6-6 6" />
  </svg>
)
export const CloseIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
)
export const ChevronLeftIcon = ({ size = 24, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M15 18l-6-6 6-6" />
  </svg>
)
export const ArrowLeftIcon = ({ size = 24, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M12 19l-7-7 7-7M19 12H5" />
  </svg>
)
export const ArrowUpIcon = ({ size = 20, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M12 19V5M5 12l7-7 7 7" />
  </svg>
)
export const FolderIcon = ({ size = 20, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M3 6.5V19h18V8.5h-9L9.5 6.5z" />
  </svg>
)
/** A branch leaving a trunk: cloning, repositories on a git host. */
export const GitBranchIcon = ({ size = 20, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M6 8v8M18 8v1.5a3.5 3.5 0 0 1-3.5 3.5H9.5A3.5 3.5 0 0 0 6 16.5" />
    <circle cx="6" cy="5.5" r="2.5" />
    <circle cx="6" cy="18.5" r="2.5" />
    <circle cx="18" cy="5.5" r="2.5" />
  </svg>
)
/** A radar scope: rings around a centre, and a sweep. */
export const RadarIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="4.5" />
    <path d="M12 12 18.4 5.6" />
  </svg>
)
export const HomeIcon = ({ size = 20, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z" />
  </svg>
)
export const ListIcon = ({ size = 20, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
  </svg>
)
export const ChipIcon = ({ size = 20, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <rect x="4" y="4" width="16" height="16" />
    <rect x="9" y="9" width="6" height="6" />
  </svg>
)
export const UsersIcon = ({ size = 20, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
)
export const ReloadIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v4h-4" />
  </svg>
)
export const ExternalIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" />
  </svg>
)
export const GlobeIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z" />
  </svg>
)
export const ChatIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M4 5h16v11H9l-5 4z" />
  </svg>
)
/** A window with a pane docked on its right edge. */
export const DockIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M3 5h18v14H3zM14 5v14" />
  </svg>
)
/** A small window floating over a larger one. */
export const PopOutIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M21 10V5H3v14h7M13 13h8v6h-8z" />
  </svg>
)
export const BoardIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M4 5h4v14H4zM10 5h4v9h-4zM16 5h4v6h-4z" />
  </svg>
)
export const CodeIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16" />
  </svg>
)
export const SearchIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4" />
  </svg>
)
export const MoreIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M5 12h.01M12 12h.01M19 12h.01" />
  </svg>
)
export const SidebarIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M3 5h18v14H3zM9 5v14" />
  </svg>
)
export const SettingsIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M4 7h9M17 7h3M4 17h3M11 17h9M15 9.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM9 19.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z" />
  </svg>
)
export const TerminalIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M4 6l6 6-6 6M12 19h8" />
  </svg>
)
export const RobotIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M5 9h14v10H5zM12 9V5M10 5h4M9 13v2M15 13v2M2 13v3M22 13v3" />
  </svg>
)
export const ServerIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01" />
  </svg>
)
export const GpuIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M3 7h18v10H3zM7 10h4v4H7zM14 10h4v4h-4zM6 17v3M10 17v3M14 17v3" />
  </svg>
)
export const ThermalIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M12 3v11M12 20a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM16 5h4M16 9h3M16 13h4" />
  </svg>
)
export const PlusIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M12 5v14M5 12h14" />
  </svg>
)
export const ChevronDownIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M6 9l6 6 6-6" />
  </svg>
)
export const ChevronRightIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M9 6l6 6-6 6" />
  </svg>
)
export const NoteIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M6 3.5h9l3.5 3.5v13.5H6zM14.5 3.5V7.5h4M9 12h6M9 15.5h6" />
  </svg>
)
/** A plug on its cord: what agents are given to use. */
export const PlugIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4" />
  </svg>
)
/** A page with a plus: a new file. */
export const FilePlusIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M13.5 3.5H6v17h12V8zM13.5 3.5V8H18M12 11.5v5M9.5 14h5" />
  </svg>
)
/** A folder with a plus: a new folder. */
export const FolderPlusIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M3 6.5V19h18V8.5h-9L9.5 6.5zM12 11.5v5M9.5 14h5" />
  </svg>
)
/** An arrow up out of a tray: files brought in from this computer. */
export const UploadIcon = ({ size = 16, ...p }: IconProps) => (
  <svg {...stroke(size, p)}>
    <path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M4 15v5h16v-5" />
  </svg>
)
