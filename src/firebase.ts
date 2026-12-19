import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { getDatabase } from 'firebase/database';

const firebaseConfig = {
  apiKey: 'AIzaSyCXtTP4nN29XmtVS0manFA6vCuRNRsok8w',
  authDomain: 'asphalt-squad-races.firebaseapp.com',
  databaseURL: 'https://asphalt-squad-races-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'asphalt-squad-races',
  storageBucket: 'asphalt-squad-races.firebasestorage.app',
  messagingSenderId: '573553289837',
  appId: '1:573553289837:web:cdfb457031cb67f7de6d64',
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
export const db = getFirestore(app);
export const rtdb = getDatabase(app);
