interface StopWorkoutControlProps {
  onConfirmStop: () => void
}

export function StopWorkoutControl({ onConfirmStop }: StopWorkoutControlProps) {
  return (
    <button
      type="button"
      className="btn-stopp"
      onClick={onConfirmStop}
      aria-label="STOPP — peata praegune harjutus ja mine valikusse"
    >
      STOPP
    </button>
  )
}
