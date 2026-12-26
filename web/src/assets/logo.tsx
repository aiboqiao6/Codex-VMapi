import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

export function Logo({ className, ...props }: ComponentProps<'img'>) {
  return (
    <img
      src='/favicon.svg?v=codex-vmapi'
      alt='Codex-VMapi'
      className={cn('size-6', className)}
      {...props}
    />
  )
}
