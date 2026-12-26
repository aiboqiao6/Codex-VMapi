import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/api')({
  beforeLoad: () => {
    throw redirect({ to: '/vm' })
  },
})
