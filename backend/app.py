"""
Flask backend for Photomath-style handwritten math recognition.
Handles image uploads, segmentation, and model inference.
"""
import os
import json
from pathlib import Path
from werkzeug.utils import secure_filename
from flask import Flask, request, jsonify
from flask_cors import CORS
import tensorflow as tf
import numpy as np
import cv2
from segment import segment_equation_image, resize_and_pad

# Flask app initialization
app = Flask(__name__)
CORS(app)  # Enable CORS globally for frontend access
app.config['MAX_CONTENT_LENGTH'] = 5 * 1024 * 1024  # 5MB max file size

# Configuration
UPLOAD_FOLDER = 'uploads'
ALLOWED_EXTENSIONS = {'png', 'jpg', 'jpeg'}
MODEL_PATH = 'models/handwritten_v3.keras'

# Global model variable (loaded at startup)
model = None
model_input_shape = None


def allowed_file(filename):
    """Check if file extension is allowed."""
    return '.' in filename and filename.rsplit('.', 1)[1].lower() in ALLOWED_EXTENSIONS


def ensure_upload_dir():
    """Ensure uploads directory exists."""
    upload_path = Path(UPLOAD_FOLDER)
    upload_path.mkdir(exist_ok=True)


def load_model_at_startup():
    """Load the Keras model once at application startup."""
    global model, model_input_shape
    
    try:
        model_path = Path(MODEL_PATH)
        if not model_path.exists():
            raise FileNotFoundError(f"Model file not found: {MODEL_PATH}")
        
        print(f"Loading model from {MODEL_PATH}...")
        model = tf.keras.models.load_model(MODEL_PATH)
        
        # Get model input shape (assuming first layer is input)
        # Handle different input shape formats: (height, width) or (height, width, channels)
        input_shape = model.input_shape[1:]  # Remove batch dimension
        if len(input_shape) == 2:
            # Grayscale: (height, width)
            model_input_shape = input_shape
        elif len(input_shape) == 3:
            # Color or grayscale with channel: (height, width, channels)
            model_input_shape = input_shape[:2]  # Use height and width
        else:
            # Default to common size if shape is unexpected
            model_input_shape = (28, 28)
            print(f"Warning: Unexpected input shape {input_shape}, defaulting to {model_input_shape}")
        
        print(f"Model loaded successfully. Input shape: {model_input_shape}")
        
    except Exception as e:
        error_msg = f"Failed to load model: {str(e)}"
        print(f"ERROR: {error_msg}")
        raise RuntimeError(error_msg)


def preprocess_symbol_for_model(symbol_img, target_shape):
    """
    Preprocess a single symbol image for model inference.
    
    Args:
        symbol_img: Normalized float32 numpy array (already normalized to [0,1])
        target_shape: Tuple of (height, width) for target size
    
    Returns:
        Preprocessed image ready for model input
    """
    # Convert from normalized float32 [0,1] back to uint8 [0,255] for resize_and_pad
    symbol_uint8 = (symbol_img * 255.0).astype(np.uint8)
    
    # Resize and pad to target shape
    resized = resize_and_pad(symbol_uint8, target_shape[1], target_shape[0])
    
    # Normalize back to [0,1] as float32
    normalized = resized.astype(np.float32) / 255.0
    
    # Add channel dimension if model expects it (check model input shape)
    if len(model.input_shape) == 4:  # (batch, height, width, channels)
        normalized = np.expand_dims(normalized, axis=-1)
    
    return normalized


def predict_symbols(symbol_images):
    """
    Run model inference on segmented symbols.
    
    Args:
        symbol_images: List of preprocessed symbol images
    
    Returns:
        List of predicted characters/numbers
    """
    if not symbol_images:
        return []
    
    predictions = []
    
    for symbol_img in symbol_images:
        # Preprocess symbol to match model input shape
        preprocessed = preprocess_symbol_for_model(symbol_img, model_input_shape)
        
        # Add batch dimension
        batch_input = np.expand_dims(preprocessed, axis=0)
        
        # Run inference
        prediction = model.predict(batch_input, verbose=0)
        
        # Get predicted class (assuming classification model)
        # If model outputs probabilities, get argmax
        if len(prediction.shape) > 1:
            predicted_class = int(np.argmax(prediction[0]))
        else:
            predicted_class = int(np.argmax(prediction))
        
        predictions.append(predicted_class)
    
    return predictions


def class_to_char(class_id):
    """
    Convert model class ID to character.
    This mapping depends on your model's training.
    Common mapping: 0-9 for digits, 10+ for operators.
    Adjust based on your actual model.
    """
    # Default mapping (adjust based on your model)
    if 0 <= class_id <= 9:
        return str(class_id)
    elif class_id == 10:
        return '+'
    elif class_id == 11:
        return '-'
    elif class_id == 12:
        return '*'
    elif class_id == 13:
        return '/'
    elif class_id == 14:
        return '='
    else:
        return f'[{class_id}]'  # Unknown class


@app.route('/predict', methods=['POST'])
def predict():
    """
    Main prediction endpoint.
    Accepts image upload, segments it, runs inference, returns predictions.
    """
    # Ensure upload directory exists
    ensure_upload_dir()
    
    # Check if file is present in request
    if 'image' not in request.files:
        return jsonify({
            'success': False,
            'error': 'No image file provided'
        }), 400
    
    file = request.files['image']
    
    # Validate filename
    if file.filename == '':
        return jsonify({
            'success': False,
            'error': 'Filename is empty'
        }), 400
    
    # Validate file extension
    if not allowed_file(file.filename):
        return jsonify({
            'success': False,
            'error': f'Invalid file extension. Allowed: {", ".join(ALLOWED_EXTENSIONS)}'
        }), 400
    
    # Secure filename and save temporarily
    filename = secure_filename(file.filename)
    filepath = os.path.join(UPLOAD_FOLDER, filename)
    
    try:
        # Save uploaded file
        file.save(filepath)
        
        # Validate file size (additional check)
        file_size = os.path.getsize(filepath)
        if file_size > app.config['MAX_CONTENT_LENGTH']:
            os.remove(filepath)
            return jsonify({
                'success': False,
                'error': f'File size exceeds limit of {app.config["MAX_CONTENT_LENGTH"]} bytes'
            }), 400
        
        # Segment the image
        try:
            symbol_images = segment_equation_image(filepath, debug=False)
        except Exception as e:
            os.remove(filepath)
            return jsonify({
                'success': False,
                'error': f'Segmentation failed: {str(e)}'
            }), 400
        
        # Check if any symbols were found
        if not symbol_images:
            os.remove(filepath)
            return jsonify({
                'success': False,
                'error': 'No symbols detected in image'
            }), 400
        
        # Run model inference
        try:
            predicted_classes = predict_symbols(symbol_images)
        except Exception as e:
            os.remove(filepath)
            return jsonify({
                'success': False,
                'error': f'Model inference failed: {str(e)}'
            }), 500
        
        # Convert class IDs to characters
        predicted_chars = [class_to_char(cid) for cid in predicted_classes]
        
        # Build expression string
        expression = ''.join(predicted_chars)
        
        # Clean up uploaded file
        os.remove(filepath)
        
        # Return success response
        return jsonify({
            'success': True,
            'predictions': predicted_classes,
            'expression': expression
        }), 200
        
    except Exception as e:
        # Clean up file if it exists
        if os.path.exists(filepath):
            os.remove(filepath)
        
        # Return error response (don't expose stack trace)
        return jsonify({
            'success': False,
            'error': f'Processing failed: {str(e)}'
        }), 500


@app.route('/health', methods=['GET'])
def health():
    """Health check endpoint."""
    return jsonify({
        'status': 'healthy',
        'model_loaded': model is not None
    }), 200


if __name__ == '__main__':
    # Ensure upload directory exists
    ensure_upload_dir()
    
    # Load model at startup
    try:
        load_model_at_startup()
    except Exception as e:
        print(f"FATAL: Cannot start server: {e}")
        exit(1)
    
    # Start Flask server
    print("Starting Flask server on http://localhost:5000")
    app.run(host='0.0.0.0', port=5000, debug=False)
