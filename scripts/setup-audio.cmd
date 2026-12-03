@echo off
rem One-time setup for the audio analysis (voice, music, sound effects) - about 1 GB of downloads.
rem Creates its own Python environment at %USERPROFILE%\.v2p\venv: PyTorch's file paths are too long for the
rem Microsoft Store Python's folder, and a separate environment keeps these big packages apart.
setlocal
set "VENV=%USERPROFILE%\.v2p\venv"
set "PANNS=%USERPROFILE%\panns_data"

if not exist "%VENV%\Scripts\python.exe" (
  echo Creating the audio environment in %VENV% ...
  python -m venv "%VENV%" || goto :fail
)
echo Installing PyTorch (CPU), PANNs, librosa, faster-whisper and ShazamIO ...
"%VENV%\Scripts\python.exe" -m pip install -q --upgrade pip
"%VENV%\Scripts\python.exe" -m pip install -q torch --index-url https://download.pytorch.org/whl/cpu || goto :fail
"%VENV%\Scripts\python.exe" -m pip install -q panns-inference librosa faster-whisper shazamio || goto :fail

if not exist "%PANNS%" mkdir "%PANNS%"
if not exist "%PANNS%\class_labels_indices.csv" (
  echo Downloading the AudioSet label list ...
  curl -sL -o "%PANNS%\class_labels_indices.csv" "http://storage.googleapis.com/us_audioset/youtube_corpus/v1/csv/class_labels_indices.csv" || goto :fail
)
if not exist "%PANNS%\Cnn14_DecisionLevelMax.pth" (
  echo Downloading the PANNs sound-event model, about 330 MB ...
  curl -sL --fail -o "%PANNS%\Cnn14_DecisionLevelMax.pth" "https://zenodo.org/record/3987831/files/Cnn14_DecisionLevelMax_mAP%%3D0.385.pth?download=1" || goto :fail
)
echo Downloading the Whisper "small" speech model, about 480 MB, if needed ...
"%VENV%\Scripts\python.exe" -c "from faster_whisper import WhisperModel; WhisperModel('small', device='cpu', compute_type='int8')" || goto :fail

echo.
echo Audio analysis is ready.
pause
exit /b 0

:fail
echo.
echo Setup failed. Check your internet connection and run this file again.
pause
exit /b 1
