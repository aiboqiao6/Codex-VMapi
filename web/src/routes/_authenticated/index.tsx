import { createFileRoute, redirect } from '@tanstack/react-router'
import { hasSession } from '@/lib/session'

export const Route = createFileRoute('/_authenticated/')({
  beforeLoad: () => {
    if (!hasSession()) throw redirect({ to: '/login' })
    throw redirect({ to: '/overview' })
  },
})
