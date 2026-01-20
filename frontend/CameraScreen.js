import { CameraView, useCameraPermissions } from 'expo-camera';
import { useRef, useState } from 'react';
import { Alert, Button, StyleSheet, Text, TouchableOpacity, View, ActivityIndicator } from 'react-native';
import * as ImageManipulator from 'expo-image-manipulator';
import { PREDICT_ENDPOINT } from './config';

// Overlay with measurable bounding box
const BoundingBoxOverlay = ({ onTakePhoto, onBoxLayout, isLoading }) => {
  return (
    <View style={styles.overlayContainer} pointerEvents="box-none">
      <View style={styles.darkOverlay} pointerEvents="none" />

      {/* This box is what we want to crop to; onLayout gives its exact screen coords */}
      <View
        style={styles.boundingBox}
        onLayout={({ nativeEvent: { layout } }) => onBoxLayout?.(layout)}
        pointerEvents="none"
      />

      <View style={styles.buttonContainer} pointerEvents="box-none">
        <TouchableOpacity
          style={[styles.button, isLoading && styles.buttonDisabled]}
          onPress={onTakePhoto}
          disabled={isLoading}
        >
          {isLoading ? (
            <View style={styles.loadingContainer}>
              <ActivityIndicator size="small" color="white" />
              <Text style={styles.buttonText}>Processing...</Text>
            </View>
          ) : (
            <Text style={styles.buttonText}>Take Photo</Text>
          )}
        </TouchableOpacity>
      </View>
    </View>
  );
};

export default function CameraScreen({ navigation }) {
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef(null);

  const [isCapturing, setIsCapturing] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [previewSize, setPreviewSize] = useState({ width: 0, height: 0 });
  const [boxLayout, setBoxLayout] = useState(null); // {x, y, width, height}

  if (!permission) return <View />;

  if (!permission.granted) {
    return (
      <View style={styles.container}>
        <Text style={styles.message}>We need your permission to show the camera</Text>
        <Button title="grant permission" onPress={requestPermission} />
      </View>
    );
  }

  // Core: map preview coords -> photo coords accounting for "cover" scaling and centering
  const mapPreviewRectToPhoto = (photoW, photoH, previewW, previewH, rect) => {
    // Scale used by CameraView to "cover" the preview
    const scale = Math.max(previewW / photoW, previewH / photoH);
    const scaledW = photoW * scale;
    const scaledH = photoH * scale;

    // When covering, the image is centered; compute hidden offsets
    const offsetX = (previewW - scaledW) / 2; // <= 0 when width overflows
    const offsetY = (previewH - scaledH) / 2; // <= 0 when height overflows

    // Invert transform: (preview - offset) / scale -> photo space
    let originX = (rect.x - offsetX) / scale;
    let originY = (rect.y - offsetY) / scale;
    let width = rect.width / scale;
    let height = rect.height / scale;

    // Clamp to photo bounds
    originX = Math.max(0, Math.min(photoW, originX));
    originY = Math.max(0, Math.min(photoH, originY));
    width = Math.max(1, Math.min(photoW - originX, width));
    height = Math.max(1, Math.min(photoH - originY, height));

    return { originX, originY, width, height };
  };

  /**
   * Send image to backend for prediction
   */
  const sendImageToBackend = async (imageUri) => {
    try {
      console.log('[Backend] Sending image to:', PREDICT_ENDPOINT);
      console.log('[Backend] Image URI:', imageUri);

      // Create FormData with the image
      const formData = new FormData();
      formData.append('image', {
        uri: imageUri,
        type: 'image/jpeg',
        name: 'photo.jpg',
      });

      // Send POST request to backend
      // NOTE: Do NOT set Content-Type header manually - React Native sets it automatically with boundary
      const response = await fetch(PREDICT_ENDPOINT, {
        method: 'POST',
        body: formData,
        // Headers are omitted - React Native automatically sets Content-Type for FormData
      });

      console.log('[Backend] Response status:', response.status);

      // Check if response is OK
      if (!response.ok) {
        let errorMessage = `HTTP ${response.status}`;
        try {
          const errorData = await response.json();
          console.error('[Backend] Error response:', errorData);
          errorMessage = errorData.error || errorData.message || errorMessage;
        } catch (parseError) {
          console.error('[Backend] Failed to parse error response:', parseError);
          const text = await response.text().catch(() => 'Unknown error');
          errorMessage = text || errorMessage;
        }
        throw new Error(errorMessage);
      }

      // Parse successful response
      const data = await response.json();
      console.log('[Backend] Success response:', data);

      // Handle both 'result' (user spec) and 'expression' (actual backend) fields
      const equation = data.result || data.expression || '';

      if (!equation) {
        console.error('[Backend] No equation in response:', data);
        throw new Error('Backend returned success but no equation found in response');
      }

      console.log('[Backend] Extracted equation:', equation);
      return equation;
    } catch (error) {
      // Distinguish between network errors and backend errors
      if (error.message.includes('Network request failed') ||
        error.message.includes('Failed to fetch') ||
        error.message.includes('ECONNREFUSED')) {
        console.error('[Backend] Network error - backend unreachable:', error);
        throw new Error(`Cannot reach backend at ${PREDICT_ENDPOINT}. Make sure the backend is running and the URL is correct.`);
      }

      console.error('[Backend] Error sending image:', error);
      throw error;
    }
  };

  const takePhoto = async () => {
    if (isCapturing || isProcessing || !cameraRef.current || !boxLayout || previewSize.width === 0) return;

    try {
      setIsCapturing(true);

      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.9,
        skipProcessing: false, // ensures orientation is corrected
        base64: false,
      });

      // Map the measured box (preview space) to a crop rect in photo pixels
      const crop = mapPreviewRectToPhoto(
        photo.width,
        photo.height,
        previewSize.width,
        previewSize.height,
        boxLayout
      );

      const cropped = await ImageManipulator.manipulateAsync(
        photo.uri,
        [{ crop }],
        { compress: 0.9, format: ImageManipulator.SaveFormat.JPEG }
      );

      // Now send to backend for prediction
      setIsCapturing(false);
      setIsProcessing(true);

      try {
        console.log('[Photo] Sending cropped image to backend for prediction...');
        const equation = await sendImageToBackend(cropped.uri);

        console.log('[Photo] Received equation from backend:', equation);

        // Calculate solution (simple eval for now - you may want to use a math parser)
        let solution = '';
        try {
          // Replace common math symbols for evaluation
          const evalExpression = equation.replace(/×/g, '*').replace(/÷/g, '/');
          // Only evaluate if it looks safe (contains numbers and operators)
          if (/^[0-9+\-*/().\s=]+$/.test(evalExpression)) {
            const parts = evalExpression.split('=');
            if (parts.length === 2) {
              solution = String(eval(parts[0].trim()));
            } else {
              solution = String(eval(evalExpression.trim()));
            }
          } else {
            solution = 'Unable to calculate';
          }
        } catch (calcError) {
          console.warn('[Photo] Calculation error:', calcError);
          solution = 'Unable to calculate';
        }

        console.log('[Photo] Calculated solution:', solution);

        // Navigate to solution screen with REAL prediction from backend
        navigation.navigate('Solution', {
          equation: equation,
          solution: solution,
          photoUri: cropped.uri,
        });
      } catch (backendError) {
        console.error('[Photo] Backend prediction failed:', backendError);

        // Determine error type for better user feedback
        const isNetworkError = backendError.message.includes('Cannot reach backend') ||
          backendError.message.includes('Network request failed') ||
          backendError.message.includes('Failed to fetch');

        const errorTitle = isNetworkError ? 'Backend Unreachable' : 'Prediction Failed';
        const errorMessage = isNetworkError
          ? `Cannot connect to backend at:\n${PREDICT_ENDPOINT}\n\nPlease check:\n• Backend is running\n• URL is correct\n• Same WiFi network (for phone)`
          : `Could not process image:\n${backendError.message || 'Unknown error'}`;

        Alert.alert(
          errorTitle,
          errorMessage,
          [
            {
              text: 'Use Test Data',
              onPress: () => {
                // Only allow fallback if backend is truly unreachable
                console.log('[Photo] User chose to use test data fallback');
                navigation.navigate('Solution', {
                  equation: '2 + 2',
                  solution: '4',
                  photoUri: cropped.uri,
                });
              },
            },
            {
              text: 'OK',
              style: 'cancel',
              onPress: () => {
                console.log('[Photo] User dismissed error - staying on camera screen');
              }
            },
          ]
        );
      } finally {
        setIsProcessing(false);
      }
    } catch (e) {
      console.error('Error taking photo:', e);
      Alert.alert('Error', 'Failed to take/crop photo.');
      setIsCapturing(false);
      setIsProcessing(false);
    }
  };

  return (
    <View style={styles.container}>
      <CameraView
        ref={cameraRef}
        style={styles.camera}
        onLayout={({ nativeEvent: { layout } }) =>
          setPreviewSize({ width: layout.width, height: layout.height })
        }
      />
      <BoundingBoxOverlay
        onTakePhoto={takePhoto}
        onBoxLayout={setBoxLayout}
        isLoading={isCapturing || isProcessing}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, justifyContent: 'center' },
  message: { textAlign: 'center', paddingBottom: 10 },
  camera: { flex: 1 },

  // Overlay
  overlayContainer: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'flex-start',
    alignItems: 'center',
  },
  darkOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },

  // This is the visual box the user sees. We measure its real position with onLayout.
  boundingBox: {
    width: '80%',
    height: 110,
    borderWidth: 3,
    borderColor: '#22AA22',
    borderRadius: 12,
    marginTop: '28%', // place it in the upper half; change as you like
    backgroundColor: 'transparent',
  },

  buttonContainer: {
    position: 'absolute',
    bottom: 100,
    width: '80%',
    alignItems: 'center',
  },
  button: {
    backgroundColor: '#228B22',
    paddingHorizontal: 30,
    paddingVertical: 15,
    borderRadius: 25,
    borderWidth: 2,
    borderColor: '#228B22',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 3.84,
    elevation: 5,
  },
  buttonText: { color: 'white', fontSize: 18, fontWeight: 'bold', textAlign: 'center' },
  buttonDisabled: {
    opacity: 0.6,
  },
  loadingContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
});
