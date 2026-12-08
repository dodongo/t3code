export {
  VoiceInputController,
  VOICE_RECORDING_LIMIT_SECONDS,
  MICROPHONE_PERMISSION_ERROR,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputErrorCode,
  type VoiceInputPhase,
  type VoiceInputState,
  type VoiceRecorder,
  type VoiceRecorderStatus,
} from "./controller.ts";
export {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  requireCloudSpeechKey,
  setCloudSpeechKey,
  transcribeCloudPcm,
  getEnvironmentSpeechStatus,
  getEnvironmentSpeechStreamUrl,
  getSpeechModelDownloadOutcome,
  installEnvironmentSpeechModel,
  linkEnvironmentSpeechModels,
  postProcessEnvironmentTranscript,
  prepareEnvironmentSpeech,
  removeEnvironmentSpeechModel,
  selectEnvironmentSpeechModel,
<<<<<<< HEAD
  unloadEnvironmentSpeechModel,
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
=======
  speakEnvironmentText,
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
  transcribeEnvironmentPcm,
  updateEnvironmentSpeechAcceleration,
  updateEnvironmentSpeechModelUnloadTimeout,
} from "./environment.ts";
export { openSpeechStream } from "./stream.ts";
export {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type PreparedVoiceTranscription,
  type VoiceStreamingSession,
  type VoiceTranscriber,
  type VoiceTranscriptionErrorCode,
  type VoiceTranscriptionOptions,
} from "./transcription.ts";
