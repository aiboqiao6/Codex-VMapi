import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/specs')({
  beforeLoad: () => {
    throw redirect({ to: '/vm' })
  },
})
